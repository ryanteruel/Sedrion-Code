// ============================================================
// SEDRION - Charging station (docking station) ESP32-S3
//
// Listens for the ESP-NOW battery reports a field node sends while in CHARGING
// mode (one report per minute, battery only) and shows the charge state:
//   - I2C LCD 16x2: node, battery voltage, percent and state
//   - RED LED  ON  = charging
//   - GREEN LED ON = fully charged
//   - both OFF     = no node heard for 3 minutes (no node docked / not in charging mode)
//
// Power saving: with no node charging, the board deep-sleeps. The radio is off in deep sleep,
// so it cannot "hear" ESP-NOW while asleep. Instead it wakes every SLEEP_MS, listens for
// LISTEN_MS (longer than the node's 60 s report interval, so one report always lands in the
// window), and goes back to sleep if nothing came. Once a node is heard it stays awake until
// that node stops reporting. Optional: a dock switch on NODE_SENSE_PIN wakes it instantly.
// Serial Monitor: 115200 baud.
// ============================================================
#include <WiFi.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <esp_sleep.h>

// ---------- pins (change to match your wiring) ----------
#define LCD_SDA          11
#define LCD_SCL          12
#define LED_RED_PIN      16      // red LED   (+220 ohm resistor to GND)
#define LED_GREEN_PIN    17      // green LED (+220 ohm resistor to GND)

// ---------- settings ----------
#define LCD_ADDRESS      0x27    // change to 0x3F if that is your LCD backpack address
#define ESPNOW_CHANNEL   1       // the node sweeps channels 1-13, so any of them works
#define MSG_TELEMETRY    0x01
#define MODE_CHARGING    1

#define FULL_MV          4150    // at or above this the cell counts as full (charger ends at 4.20 V)
#define FULL_CONFIRM     2       // reports in a row at/above FULL_MV before showing FULL
#define RECHARGE_MV      4050    // drop below this and it shows CHARGING again
#define NODE_TIMEOUT_MS  180000  // nothing heard for 3 min = no node docked (node reports every 60 s)

// ---------- sleep ----------
#define SLEEP_MS         120000  // deep sleep this long between listening windows (2 min)
#define LISTEN_MS        65000   // listen this long after waking (node reports every 60 s)
// Optional instant wake: a switch/contact that pulls this pin HIGH when a node sits in the dock.
// Must be an RTC GPIO (GPIO 0-21 on ESP32-S3). Set to -1 if you have no such switch.
#define NODE_SENSE_PIN   -1

LiquidCrystal_I2C lcd(LCD_ADDRESS, 16, 2);

// ---------- packet (MUST match the field node's TelemetryPacket) ----------
struct __attribute__((packed)) TelemetryPacket {
  uint8_t  msgType;
  uint16_t senderID;
  uint16_t packetID;
  int16_t  tofMM;        // -1 while charging (not measured)
  uint8_t  rain;
  uint16_t batteryMV;
  uint8_t  mode;         // 0 = operational, 1 = charging
  char     nodeTag[8];
};

struct RxItem {
  TelemetryPacket pkt;
  uint8_t mac[6];
};

enum ChargeState { NO_NODE, CHARGING, FULL };

QueueHandle_t rxQueue;
TelemetryPacket latest = {};
bool     haveNode    = false;
uint32_t lastHeardAt = 0;
uint16_t lastSender  = 0xFFFF;
uint16_t lastPacket  = 0;
uint8_t  fullCount   = 0;
ChargeState state    = NO_NODE;
ChargeState shown    = (ChargeState)255;
uint32_t listenUntil = 0;

// ---------- battery voltage -> percent (single-cell Li-ion) ----------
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

// ---------- LEDs ----------
void setLeds(ChargeState s) {
  digitalWrite(LED_RED_PIN,   s == CHARGING ? HIGH : LOW);
  digitalWrite(LED_GREEN_PIN, s == FULL     ? HIGH : LOW);
}

// ---------- LCD ----------
void showLcd() {
  lcd.clear();
  if (state == NO_NODE) {
    lcd.setCursor(0, 0); lcd.print("SEDRION DOCK");
    lcd.setCursor(0, 1); lcd.print("Waiting for node");
    return;
  }
  char tag[9];
  memcpy(tag, latest.nodeTag, 8);
  tag[8] = '\0';

  // Line 1: "Node B2  CHARGING" / "Node B2  FULL"
  lcd.setCursor(0, 0);
  lcd.print("Node "); lcd.print(tag);
  lcd.setCursor(state == FULL ? 12 : 8, 0);
  lcd.print(state == FULL ? "FULL" : "CHARGING");

  // Line 2: "4.12V      92%"
  lcd.setCursor(0, 1);
  lcd.print(latest.batteryMV / 1000.0, 2); lcd.print("V");
  char pct[6];
  snprintf(pct, sizeof(pct), "%3u%%", batteryPercent(latest.batteryMV));
  lcd.setCursor(12, 1);
  lcd.print(pct);
}

void updateState(ChargeState s) {
  state = s;
  setLeds(state);
  showLcd();
  if (state != shown) {
    shown = state;
    Serial.printf("[DOCK] State -> %s\n", state == FULL ? "FULL (green)" : state == CHARGING ? "CHARGING (red)" : "NO NODE (LEDs off)");
  }
}

// ---------- deep sleep ----------
void goToSleep() {
  Serial.printf("[DOCK] No node charging - sleeping for %lus\n", (unsigned long)(SLEEP_MS / 1000));
  setLeds(NO_NODE);
  lcd.clear();
  lcd.noBacklight();
  esp_now_deinit();
  WiFi.mode(WIFI_OFF);
  Serial.flush();

  esp_sleep_enable_timer_wakeup((uint64_t)SLEEP_MS * 1000ULL);
#if NODE_SENSE_PIN >= 0
  esp_sleep_enable_ext0_wakeup((gpio_num_t)NODE_SENSE_PIN, 1);   // wake at once when a node is docked
#endif
  esp_deep_sleep_start();
}

// ---------- ESP-NOW receive callback (runs in the WiFi task: just queue it) ----------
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
  xQueueSend(rxQueue, &item, 0);
}

void setup() {
  Serial.begin(115200);
  delay(1000);

  pinMode(LED_RED_PIN, OUTPUT);
  pinMode(LED_GREEN_PIN, OUTPUT);
  setLeds(NO_NODE);

  Wire.begin(LCD_SDA, LCD_SCL);
  lcd.init();
  lcd.backlight();

  // Quick LED test at power-up: red, then green
  digitalWrite(LED_RED_PIN, HIGH);   delay(300); digitalWrite(LED_RED_PIN, LOW);
  digitalWrite(LED_GREEN_PIN, HIGH); delay(300); digitalWrite(LED_GREEN_PIN, LOW);

  const esp_sleep_wakeup_cause_t cause = esp_sleep_get_wakeup_cause();
  Serial.printf("[DOCK] Woke up: %s\n",
                cause == ESP_SLEEP_WAKEUP_TIMER ? "timer (checking for a node)" :
                cause == ESP_SLEEP_WAKEUP_EXT0  ? "node placed in dock" : "power on");
#if NODE_SENSE_PIN >= 0
  pinMode(NODE_SENSE_PIN, INPUT_PULLDOWN);
#endif

  updateState(NO_NODE);
  lcd.setCursor(0, 1); lcd.print("Listening...    ");

  rxQueue = xQueueCreate(8, sizeof(RxItem));

  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  esp_wifi_set_channel(ESPNOW_CHANNEL, WIFI_SECOND_CHAN_NONE);
  if (esp_now_init() != ESP_OK) {
    Serial.println("ESP-NOW init FAILED");
    lcd.clear(); lcd.print("ESP-NOW FAILED");
    while (true) delay(1000);
  }
  esp_now_register_recv_cb(onDataRecv);

  Serial.println("=== SEDRION CHARGING STATION READY ===");
  Serial.print("This board's MAC: ");
  Serial.println(WiFi.macAddress());
  listenUntil = millis() + LISTEN_MS;
}

void loop() {
  RxItem item;
  if (xQueueReceive(rxQueue, &item, pdMS_TO_TICKS(100)) == pdTRUE) {
    const TelemetryPacket &p = item.pkt;

    // The node sends each report on every channel; ignore the repeats.
    if (!(p.senderID == lastSender && p.packetID == lastPacket) && p.mode == MODE_CHARGING) {
      lastSender  = p.senderID;
      lastPacket  = p.packetID;
      latest      = p;
      haveNode    = true;
      lastHeardAt = millis();

      // FULL after FULL_CONFIRM reports at/above FULL_MV; back to CHARGING below RECHARGE_MV.
      if (p.batteryMV >= FULL_MV) {
        if (fullCount < 255) fullCount++;
      } else {
        fullCount = 0;
      }
      ChargeState next;
      if (state == FULL) next = (p.batteryMV < RECHARGE_MV) ? CHARGING : FULL;
      else               next = (fullCount >= FULL_CONFIRM) ? FULL : CHARGING;
      updateState(next);

      char tag[9];
      memcpy(tag, p.nodeTag, 8);
      tag[8] = '\0';
      Serial.printf("[%s | Device %u | pkt %u] Battery %u mV (%u%%) -> %s\n",
                    tag, p.senderID, p.packetID, p.batteryMV, batteryPercent(p.batteryMV),
                    state == FULL ? "FULL" : "CHARGING");
    }
  }

  // No report for 3 minutes: the node was undocked or switched back to operational.
  if (haveNode && millis() - lastHeardAt > NODE_TIMEOUT_MS) {
    haveNode  = false;
    fullCount = 0;
    updateState(NO_NODE);
    goToSleep();
  }

  // Woke up and heard nothing during the listening window: back to sleep.
  if (!haveNode && (int32_t)(millis() - listenUntil) >= 0) {
    goToSleep();
  }
}
