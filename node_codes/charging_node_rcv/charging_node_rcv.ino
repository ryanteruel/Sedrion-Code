// ============================================================
// SEDRION - ESP-NOW charging-node battery receiver (test receiver)
//
// Listens for the ESP-NOW broadcasts a field node sends while in CHARGING
// mode and prints its battery voltage and percentage in the Serial Monitor.
// Works on any ESP32 / ESP32-S3 board. Serial Monitor: 115200 baud.
// ============================================================
#include <WiFi.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <esp_now.h>
#include <esp_wifi.h>

// ---------- settings ----------
#define ESPNOW_CHANNEL   1      // the node sweeps channels 1-13, so any of them works
#define MSG_TELEMETRY    0x01
#define MODE_CHARGING    1
#define IDLE_NOTICE_MS   15000  // print "waiting" if nothing is heard for this long
#define LCD_ADDRESS      0x27   // change to 0x3F if that is your LCD backpack address
#define LCD_PAGE_MS      2000

LiquidCrystal_I2C lcd(LCD_ADDRESS, 16, 2);

// ---------- packet (MUST match the field node's TelemetryPacket) ----------
struct __attribute__((packed)) TelemetryPacket {
  uint8_t  msgType;
  uint16_t senderID;
  uint16_t packetID;
  int16_t  tofMM;
  uint8_t  rain;
  uint16_t batteryMV;
  uint8_t  mode;         // 0 = operational, 1 = charging
  char     nodeTag[8];
};

struct RxItem {
  TelemetryPacket pkt;
  uint8_t mac[6];
};

QueueHandle_t rxQueue;
uint32_t lastHeardAt = 0;
uint16_t lastSender  = 0xFFFF;
uint16_t lastPacket  = 0;
TelemetryPacket latestPkt = {};
uint8_t latestMac[6] = {};
bool havePacket = false;
uint32_t lastLcdPageAt = 0;
uint8_t lcdPage = 0;

// ---------- battery voltage -> percent (typical single-cell Li-ion / LiPo curve) ----------
// Sorted from full to empty. Replace the values if your cell is different.
struct VPoint { uint16_t mv; uint8_t pct; };
static const VPoint CURVE[] = {
  {4200, 100}, {4150, 95}, {4110, 90}, {4080, 85}, {4020, 80},
  {3980, 75},  {3950, 70}, {3910, 65}, {3870, 60}, {3850, 55},
  {3840, 50},  {3820, 45}, {3800, 40}, {3790, 35}, {3770, 30},
  {3750, 25},  {3730, 20}, {3710, 15}, {3690, 10}, {3610, 5},
  {3270, 0}
};
static const int CURVE_N = sizeof(CURVE) / sizeof(CURVE[0]);

uint8_t batteryPercent(uint16_t mv) {
  if (mv >= CURVE[0].mv) return 100;
  for (int i = 1; i < CURVE_N; i++) {
    if (mv >= CURVE[i].mv) {
      int32_t span = CURVE[i - 1].mv - CURVE[i].mv;
      int32_t gain = CURVE[i - 1].pct - CURVE[i].pct;
      return (uint8_t)(CURVE[i].pct + ((int32_t)(mv - CURVE[i].mv) * gain) / span);
    }
  }
  return 0;
}

void printBar(uint8_t pct) {
  const int W = 20;
  int filled = (pct * W + 50) / 100;
  Serial.print('[');
  for (int i = 0; i < W; i++) Serial.print(i < filled ? '#' : '-');
  Serial.print(']');
}

void showLcdPage() {
  lcd.clear();
  if (!havePacket) {
    lcd.setCursor(0, 0);
    lcd.print("SEDRION RX");
    lcd.setCursor(0, 1);
    lcd.print("Waiting for node");
    return;
  }

  char tag[9];
  memcpy(tag, latestPkt.nodeTag, 8);
  tag[8] = '\0';
  const uint8_t pct = batteryPercent(latestPkt.batteryMV);

  switch (lcdPage) {
    case 0:
      lcd.setCursor(0, 0);
      lcd.print("Node "); lcd.print(tag); lcd.print(" ID:"); lcd.print(latestPkt.senderID);
      lcd.setCursor(0, 1);
      lcd.print("Packet: "); lcd.print(latestPkt.packetID);
      break;
    case 1:
      lcd.setCursor(0, 0);
      lcd.print("Mode: "); lcd.print(latestPkt.mode == MODE_CHARGING ? "CHARGING" : "OPERATIONAL");
      lcd.setCursor(0, 1);
      lcd.print("ToF: "); lcd.print(latestPkt.tofMM); lcd.print(" mm");
      break;
    case 2:
      lcd.setCursor(0, 0);
      lcd.print("Rain: "); lcd.print(latestPkt.rain); lcd.print("%");
      lcd.setCursor(0, 1);
      lcd.print("Battery: "); lcd.print(latestPkt.batteryMV / 1000.0, 2); lcd.print("V");
      break;
    case 3:
      lcd.setCursor(0, 0);
      lcd.print("Battery: "); lcd.print(latestPkt.batteryMV); lcd.print("mV");
      lcd.setCursor(0, 1);
      lcd.print("Charge: "); lcd.print(pct); lcd.print("%");
      break;
    default:
      lcd.setCursor(0, 0);
      lcd.print("MAC ");
      for (int i = 0; i < 3; i++) {
        if (i) lcd.print(':');
        if (latestMac[i] < 16) lcd.print('0');
        lcd.print(latestMac[i], HEX);
      }
      lcd.setCursor(0, 1);
      for (int i = 3; i < 6; i++) {
        if (i > 3) lcd.print(':');
        if (latestMac[i] < 16) lcd.print('0');
        lcd.print(latestMac[i], HEX);
      }
      break;
  }
}

// ---------- ESP-NOW receive callback (runs in the WiFi task: just queue, print later) ----------
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
void onDataRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  const uint8_t *mac = info->src_addr;
#else
void onDataRecv(const uint8_t *mac, const uint8_t *data, int len) {
#endif
  if (len != (int)sizeof(TelemetryPacket) || data[0] != MSG_TELEMETRY) return;
  RxItem item;
  memcpy(&item.pkt, data, sizeof(TelemetryPacket));
  memcpy(item.mac, mac, 6);
  xQueueSend(rxQueue, &item, 0);   // drop if the queue is full
}

void setup() {
  Serial.begin(115200);
  delay(1500);

  Wire.begin(11, 12);  // SDA=11, SCL=12
  lcd.init();
  lcd.backlight();
  showLcdPage();

  rxQueue = xQueueCreate(8, sizeof(RxItem));

  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  esp_wifi_set_channel(ESPNOW_CHANNEL, WIFI_SECOND_CHAN_NONE);

  if (esp_now_init() != ESP_OK) {
    Serial.println("ESP-NOW init FAILED");
    while (true) delay(1000);
  }
  esp_now_register_recv_cb(onDataRecv);

  Serial.println("=== SEDRION CHARGING RECEIVER READY ===");
  Serial.print("This board's MAC: ");
  Serial.println(WiFi.macAddress());
  Serial.printf("Listening on channel %d...\n", ESPNOW_CHANNEL);
  lastHeardAt = millis();
}

void loop() {
  RxItem item;
  if (xQueueReceive(rxQueue, &item, pdMS_TO_TICKS(100)) == pdTRUE) {
    const TelemetryPacket &p = item.pkt;
    lastHeardAt = millis();

    // The node broadcasts the same packet on every channel; neighbouring channels can
    // overlap, so ignore a repeat of the packet we just printed.
    if (p.senderID == lastSender && p.packetID == lastPacket) return;
    lastSender = p.senderID;
    lastPacket = p.packetID;
    latestPkt = p;
    memcpy(latestMac, item.mac, sizeof(latestMac));
    havePacket = true;
    showLcdPage();

    char tag[9];
    memcpy(tag, p.nodeTag, 8);
    tag[8] = '\0';

    uint8_t pct = batteryPercent(p.batteryMV);

    Serial.printf("[%s | Device %u | pkt %u | %s]\n", tag, p.senderID, p.packetID,
                  p.mode == MODE_CHARGING ? "CHARGING" : "OPERATIONAL");
    Serial.printf("  Battery: %u mV  ", p.batteryMV);
    printBar(pct);
    Serial.printf("  %u%%\n", pct);
    Serial.printf("  ToF: %d mm   Rain: %u%%   From MAC %02X:%02X:%02X:%02X:%02X:%02X\n\n",
                  p.tofMM, p.rain,
                  item.mac[0], item.mac[1], item.mac[2], item.mac[3], item.mac[4], item.mac[5]);
  }

  if (millis() - lastHeardAt > IDLE_NOTICE_MS) {
    Serial.println("(no charging-node packets heard - is the node in CHARGING mode?)");
    lastHeardAt = millis();
  }

  if (havePacket && millis() - lastLcdPageAt >= LCD_PAGE_MS) {
    lastLcdPageAt = millis();
    lcdPage = (lcdPage + 1) % 5;
    showLcdPage();
  }
}
