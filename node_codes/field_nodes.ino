#include <SPI.h>
#include <RadioLib.h>
#include <Wire.h>
#include <Adafruit_VL53L1X.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>

// ============================================================
// PER-DEVICE CONFIG - CHANGE THESE TWO LINES FOR EACH BOARD
//   Node 1:  DEVICE_ID 1, NODE_TAG "A1"   -> database name NODE_01
//   Node 2:  DEVICE_ID 2, NODE_TAG "B2"   -> database name NODE_02
//   Node 3:  DEVICE_ID 3, NODE_TAG "C3"   -> database name NODE_03
// ============================================================
#define DEVICE_ID       1
#define NODE_TAG        "A1"

// --- Timing (demo) ---
#define CYCLE_MS         5000    // operational: send level + rain + battery every 5 s
#define CHARGING_CYCLE_MS 60000  // charging: send battery only, once a minute
#define CYCLE_JITTER_MS  300     // random 0-300 ms added to each cycle so boards never stay in lockstep

// --- Mesh relay ---
#define RELAY_QUEUE_SIZE 8       // packets waiting to be forwarded in the next cycle

// --- LoRa Pinout (ESP32-S3 + Wio-SX1262) ---
#define LORA_SCK        7
#define LORA_MOSI       9
#define LORA_MISO       8
#define LORA_NSS        5
#define LORA_DIO1       2
#define LORA_RST        6
#define LORA_BUSY       4
#define LORA_RF_SW      21       // LOW = TX, HIGH = RX

// --- ToF I2C Pins ---
#define TOF_SDA         11
#define TOF_SCL         12

// --- Rain Sensor Pins ---
#define RAIN_AO_PIN     10
#define RAIN_PWR_PIN    13
#define RAIN_DRY_RAW    4095
#define RAIN_WET_RAW    1200

// --- Battery Monitor Pins (10k - 10k divider + P-MOSFET) ---
#define BAT_ADC_PIN     1
#define BAT_EN_PIN      15       // LOW = MOSFET ON, HIGH = OFF
const float DIVIDER_RATIO = 2.0; // 10k / 10k voltage divider
// Calibration: meter reading / node reading, measured per board.
// Start at 1.0, compare with a multimeter, then set it. (1.044 was the first estimate.)
const float BAT_CAL = 1.044;

// ============================================================
// SHARED PROTOCOL DEFINITIONS (MUST MATCH GATEWAY)
// ============================================================
#define MSG_TELEMETRY   0x01
#define MSG_COMMAND     0x02

#define MODE_OPERATIONAL 0
#define MODE_CHARGING    1

#define CMD_SET_MODE    0x01
#define CMD_READ_NOW    0x02

struct __attribute__((packed)) TelemetryPacket {
  uint8_t  msgType;      // MSG_TELEMETRY (0x01)
  uint16_t senderID;
  uint16_t packetID;
  int16_t  tofMM;
  uint8_t  rain;
  uint16_t batteryMV;
  uint8_t  mode;         // 0 = operational, 1 = charging
  char     nodeTag[8];
};

struct __attribute__((packed)) CommandPacket {
  uint8_t  msgType;      // MSG_COMMAND (0x02)
  uint16_t targetID;     // Target DEVICE_ID (0xFFFF = all nodes)
  uint16_t cmdID;        // Unique command sequence for deduplication
  uint8_t  cmdType;      // CMD_SET_MODE or CMD_READ_NOW
  uint8_t  argValue;     // e.g., MODE_OPERATIONAL or MODE_CHARGING
};

// ============================================================
// GLOBALS
// ============================================================
SX1262 radio = new Module(LORA_NSS, LORA_DIO1, LORA_RST, LORA_BUSY);
Adafruit_VL53L1X tof = Adafruit_VL53L1X();

uint8_t  currentMode   = MODE_OPERATIONAL;
uint16_t nextPacketID  = 1;      // random value set in setup()
uint32_t nextCycleAt   = 0;
bool     forceReadNow  = false;
bool     espNowReady   = false;

volatile bool rxFlag = false;
void IRAM_ATTR onDio1Rise() {
  rxFlag = true;
}

// ---------- duplicate filter: (type, sender id, packet number) ----------
struct SeenEntry {
  uint8_t  msgType;
  uint16_t sourceID;
  uint16_t seqID;
};
#define SEEN_CACHE_SIZE 24
SeenEntry seenCache[SEEN_CACHE_SIZE];
uint8_t   seenIdx = 0;

// Returns true if this exact packet was already seen. Otherwise remembers it.
bool isDuplicateAndRecord(uint8_t msgType, uint16_t sourceID, uint16_t seqID) {
  for (uint8_t i = 0; i < SEEN_CACHE_SIZE; i++) {
    if (seenCache[i].msgType == msgType &&
        seenCache[i].sourceID == sourceID &&
        seenCache[i].seqID == seqID) {
      return true;
    }
  }
  seenCache[seenIdx] = { msgType, sourceID, seqID };
  seenIdx = (seenIdx + 1) % SEEN_CACHE_SIZE;
  return false;
}

// ---------- relay queue: packets heard from other nodes, sent after our own ----------
TelemetryPacket relayQueue[RELAY_QUEUE_SIZE];
uint8_t relayCount = 0;

void queueRelay(const TelemetryPacket &p) {
  if (relayCount >= RELAY_QUEUE_SIZE) {
    Serial.println("[MESH] Relay queue full, dropping packet");
    return;
  }
  relayQueue[relayCount++] = p;
  Serial.printf("[MESH] Queued packet from Node %u id=%u (will forward next cycle)\n",
                p.senderID, p.packetID);
}

// ============================================================
// RF SWITCH & RADIO HELPERS
// ============================================================
void setRfSwitchTx() { digitalWrite(LORA_RF_SW, LOW); }
void setRfSwitchRx() { digitalWrite(LORA_RF_SW, HIGH); }

void startLoRaListening() {
  setRfSwitchRx();
  rxFlag = false;
  radio.startReceive();
}

// Transmit then go straight back to listening
int txLoRa(const uint8_t* data, size_t len) {
  setRfSwitchTx();
  int state = radio.transmit((uint8_t*)data, len);
  startLoRaListening();
  return state;
}

void forwardQueuedPackets() {
  for (uint8_t i = 0; i < relayCount; i++) {
    delay(50);   // short gap after our own packet / between forwards
    int state = txLoRa((uint8_t*)&relayQueue[i], sizeof(TelemetryPacket));
    Serial.printf("[MESH] Forwarding packet from Node %u id=%u %s\n",
                  relayQueue[i].senderID, relayQueue[i].packetID,
                  state == RADIOLIB_ERR_NONE ? "OK" : "FAILED");
  }
  relayCount = 0;
}

void initEspNow() {
  if (espNowReady) return;
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  if (esp_now_init() != ESP_OK) {
    Serial.println("[ESP-NOW] Init failed");
    return;
  }
  esp_now_peer_info_t peerInfo = {};
  memset(peerInfo.peer_addr, 0xFF, 6); // Broadcast MAC
  peerInfo.channel = 0;
  peerInfo.encrypt = false;
  esp_now_add_peer(&peerInfo);
  espNowReady = true;
  Serial.println("[ESP-NOW] Ready for charging broadcasts");
}

void stopEspNow() {
  if (!espNowReady) return;
  esp_now_deinit();
  WiFi.mode(WIFI_OFF);
  espNowReady = false;
  Serial.println("[ESP-NOW] Stopped (Operational mode)");
}

void broadcastEspNow(const TelemetryPacket &pkt) {
  initEspNow();
  if (!espNowReady) return;
  uint8_t bcast[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
  // Sweep channels 1-13 so Gateway receives regardless of router Wi-Fi channel
  for (uint8_t ch = 1; ch <= 13; ch++) {
    esp_wifi_set_channel(ch, WIFI_SECOND_CHAN_NONE);
    esp_now_send(bcast, (uint8_t*)&pkt, sizeof(pkt));
    delay(4);
  }
}

// ============================================================
// SENSOR READERS
// ============================================================
uint16_t readBatteryMV() {
  digitalWrite(BAT_EN_PIN, LOW);   // P-MOSFET ON
  delay(20);
  analogReadMilliVolts(BAT_ADC_PIN);   // discard first read, the input needs to settle

  long sum = 0;
  for (int i = 0; i < 16; i++) {
    sum += analogReadMilliVolts(BAT_ADC_PIN);
    delay(2);
  }
  uint32_t pinMV = sum / 16;

  digitalWrite(BAT_EN_PIN, HIGH);  // P-MOSFET OFF
  return (uint16_t)(pinMV * DIVIDER_RATIO * BAT_CAL);
}

uint8_t readRainPercent() {
  digitalWrite(RAIN_PWR_PIN, HIGH);
  delay(50);

  long sum = 0;
  for (int i = 0; i < 16; i++) {
    sum += analogRead(RAIN_AO_PIN);
    delay(2);
  }
  int raw = sum / 16;

  digitalWrite(RAIN_PWR_PIN, LOW);

  int pct = map(raw, RAIN_DRY_RAW, RAIN_WET_RAW, 0, 100);
  return (uint8_t)constrain(pct, 0, 100);
}

int16_t readToFMM() {
  uint32_t start = millis();
  while (!tof.dataReady() && (millis() - start < 100)) {
    delay(5);
  }
  if (!tof.dataReady()) return -1;
  int16_t d = tof.distance();
  tof.clearInterrupt();
  return d;
}

TelemetryPacket buildTelemetryPacket() {
  TelemetryPacket pkt;
  pkt.msgType   = MSG_TELEMETRY;
  pkt.senderID  = DEVICE_ID;
  pkt.packetID  = nextPacketID++;
  if (currentMode == MODE_CHARGING) {
    // Battery-only report: the ToF and rain sensor are not read while charging.
    // tofMM = -1 tells the server there is no level reading in this packet.
    pkt.tofMM   = -1;
    pkt.rain    = 0;
  } else {
    pkt.tofMM   = readToFMM();
    pkt.rain    = readRainPercent();
  }
  pkt.batteryMV = readBatteryMV();
  pkt.mode      = currentMode;
  memset(pkt.nodeTag, 0, sizeof(pkt.nodeTag));
  strncpy(pkt.nodeTag, NODE_TAG, sizeof(pkt.nodeTag) - 1);

  // Remember our own packet so an echo of it is rejected as a duplicate
  isDuplicateAndRecord(pkt.msgType, pkt.senderID, pkt.packetID);
  return pkt;
}

// ============================================================
// INCOMING LORA PACKET HANDLER (COMMANDS + DUPLICATE CHECK + QUEUE FOR RELAY)
// ============================================================
void handleIncomingLoRa() {
  if (!rxFlag) return;
  rxFlag = false;

  size_t len = radio.getPacketLength();
  if (len == 0 || len > 64) {
    startLoRaListening();
    return;
  }

  uint8_t buf[64];
  int state = radio.readData(buf, len);
  if (state != RADIOLIB_ERR_NONE) {
    startLoRaListening();
    return;
  }

  uint8_t msgType = buf[0];

  // 1. Command packet from the gateway
  if (msgType == MSG_COMMAND && len == sizeof(CommandPacket)) {
    CommandPacket cmd;
    memcpy(&cmd, buf, sizeof(cmd));

    if (isDuplicateAndRecord(MSG_COMMAND, cmd.targetID, cmd.cmdID)) {
      Serial.println("[RX] Ignored duplicate command");
      startLoRaListening();
      return;
    }

    if (cmd.targetID == DEVICE_ID || cmd.targetID == 0xFFFF) {
      if (cmd.cmdType == CMD_SET_MODE) {
        currentMode = (cmd.argValue == MODE_CHARGING) ? MODE_CHARGING : MODE_OPERATIONAL;
        Serial.print("[CMD] Switched mode -> ");
        Serial.println(currentMode == MODE_CHARGING ? "CHARGING (battery only, every 60 s, LoRa + ESP-NOW)" : "OPERATIONAL (LoRa TX/RX)");

        if (currentMode == MODE_CHARGING) {
          relayCount = 0;          // docked nodes do not relay
          tof.stopRanging();       // no level/rain readings while charging
          initEspNow();
          forceReadNow = true;     // send the first battery report right away
        } else {
          stopEspNow();
          tof.startRanging();
          forceReadNow = true;     // report right away in operational mode
        }
      } else if (cmd.cmdType == CMD_READ_NOW) {
        Serial.println("[CMD] Immediate reading requested");
        forceReadNow = true;
      }
    }
  }
  // 2. Telemetry from another node: reject if already seen, otherwise queue it
  else if (msgType == MSG_TELEMETRY && len == sizeof(TelemetryPacket)) {
    TelemetryPacket heard;
    memcpy(&heard, buf, sizeof(heard));

    if (isDuplicateAndRecord(MSG_TELEMETRY, heard.senderID, heard.packetID)) {
      Serial.printf("[RX] Rejected duplicate from Node %u id=%u\n", heard.senderID, heard.packetID);
    } else if (currentMode == MODE_OPERATIONAL && heard.senderID != DEVICE_ID) {
      queueRelay(heard);
    }
  }

  startLoRaListening();
}

// ============================================================
// SETUP & LOOP
// ============================================================
void setup() {
  Serial.begin(115200);
  delay(2000);

  // Random starting packet id so a reboot never repeats recent numbers and the
  // gateway's duplicate filter does not discard the first packets after a reflash.
  nextPacketID = (uint16_t)(esp_random() & 0xFFFF);
  if (nextPacketID == 0) nextPacketID = 1;

  // Battery P-MOSFET & ADC
  pinMode(BAT_EN_PIN, OUTPUT);
  digitalWrite(BAT_EN_PIN, HIGH);
  analogReadResolution(12);
  analogSetPinAttenuation(BAT_ADC_PIN, ADC_11db);
  pinMode(BAT_ADC_PIN, INPUT);

  // Rain sensor
  pinMode(RAIN_AO_PIN, INPUT);
  pinMode(RAIN_PWR_PIN, OUTPUT);
  digitalWrite(RAIN_PWR_PIN, LOW);

  // VL53L1X ToF
  Wire.begin(TOF_SDA, TOF_SCL);
  if (!tof.begin(0x29, &Wire)) {
    Serial.print("VL53L1X init FAILED: ");
    Serial.println(tof.vl_status);
    while (true) delay(1000);
  }
  tof.startRanging();
  tof.setTimingBudget(50);

  // RF Switch & LoRa Init
  pinMode(LORA_RF_SW, OUTPUT);
  setRfSwitchRx();

  SPI.begin(LORA_SCK, LORA_MISO, LORA_MOSI, LORA_NSS);
  int state = radio.begin(915.0, 125.0, 9, 7, 0x12, 10, 8, 1.8);
  if (state != RADIOLIB_ERR_NONE) {
    Serial.print("LoRa INIT FAILED: ");
    Serial.println(state);
    while (true) delay(1000);
  }
  radio.setDio2AsRfSwitch(true);
  radio.setPacketReceivedAction(onDio1Rise);

  startLoRaListening();

  nextCycleAt = millis() + random(500, 1500);   // first packet shortly after boot

  Serial.println("=== SEDRION FIELD NODE READY ===");
  Serial.printf("Device ID: %u  (database name: NODE_%02u, tag: %s)\n", DEVICE_ID, DEVICE_ID, NODE_TAG);
}

void loop() {
  // Between cycles the node stays in listening mode
  handleIncomingLoRa();

  uint32_t now = millis();
  bool due = (int32_t)(now - nextCycleAt) >= 0;

  if (forceReadNow || due) {
    forceReadNow = false;
    nextCycleAt  = now + (currentMode == MODE_CHARGING ? CHARGING_CYCLE_MS : CYCLE_MS)
                   + random(0, CYCLE_JITTER_MS + 1);

    TelemetryPacket pkt = buildTelemetryPacket();

    if (currentMode == MODE_OPERATIONAL) {
      // 1. Own packet first
      int state = txLoRa((uint8_t*)&pkt, sizeof(pkt));
      if (state == RADIOLIB_ERR_NONE) {
        Serial.printf("[LORA TX] id=%u tof=%dmm rain=%u%% bat=%umV\n",
                      pkt.packetID, pkt.tofMM, pkt.rain, pkt.batteryMV);
      } else {
        Serial.print("[LORA TX FAILED] ");
        Serial.println(state);
      }
      // 2. Then forward whatever was heard and queued since the last cycle
      forwardQueuedPackets();
    } else {
      // Charging: battery-only report once a minute.
      //  - over LoRa, so the dashboard gets it through the mesh even when the dock is far from the gateway
      //  - over ESP-NOW, for the charging station's LCD and LEDs
      int state = txLoRa((uint8_t*)&pkt, sizeof(pkt));
      broadcastEspNow(pkt);
      Serial.printf("[CHARGING] battery=%umV  LoRa %s + ESP-NOW (next report in %us)\n",
                    pkt.batteryMV, state == RADIOLIB_ERR_NONE ? "OK" : "FAILED",
                    (unsigned)(CHARGING_CYCLE_MS / 1000));
    }
  }
}