#include <SPI.h>
#include <RadioLib.h>
#include <WiFi.h>
#include <esp_now.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>

// ============================================================
// NETWORK CONFIG - fill in before flashing
// ============================================================
const char* WIFI_SSID   = "iPhone";
const char* WIFI_PASS   = "ysheemanok";   // <-- paste your Wi-Fi password here
const char* MQTT_SERVER = "172.20.10.2";          // laptop running Mosquitto (check with ipconfig)
const int   MQTT_PORT   = 1883;

// --- LoRa Pinout (ESP32-S3 + Wio-SX1262, same as field node) ---
#define LORA_SCK        7
#define LORA_MOSI       9
#define LORA_MISO       8
#define LORA_NSS        5
#define LORA_DIO1       2
#define LORA_RST        6
#define LORA_BUSY       4
#define LORA_RF_SW      21       // LOW = TX, HIGH = RX

// ============================================================
// SHARED PROTOCOL DEFINITIONS (MUST MATCH FIELD NODE)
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
  uint16_t targetID;
  uint16_t cmdID;
  uint8_t  cmdType;
  uint8_t  argValue;
};

// ============================================================
// GLOBALS
// ============================================================
SX1262 radio = new Module(LORA_NSS, LORA_DIO1, LORA_RST, LORA_BUSY);
WiFiClient espClient;
PubSubClient mqtt(espClient);

uint16_t nextCmdID = 1;

// One pending command per node, re-sent right after that node's next uplink
struct PendingCmd {
  bool          active;
  CommandPacket pkt;
  uint8_t       retriesLeft;
};
#define MAX_PENDING_CMDS 16
PendingCmd pendingCmds[MAX_PENDING_CMDS];

// Duplicate-suppression ring buffer
struct SeenEntry {
  uint16_t senderID;
  uint16_t packetID;
};
#define SEEN_CACHE_SIZE 32
SeenEntry seenCache[SEEN_CACHE_SIZE];
uint8_t   seenIdx = 0;

// Packet handed over from the ESP-NOW callback
volatile bool espNowHasPkt = false;
TelemetryPacket espNowPktBuf;

volatile bool rxFlag = false;
void IRAM_ATTR onDio1Rise() {
  rxFlag = true;
}

bool isDuplicateTelemetry(uint16_t senderID, uint16_t packetID) {
  for (uint8_t i = 0; i < SEEN_CACHE_SIZE; i++) {
    if (seenCache[i].senderID == senderID && seenCache[i].packetID == packetID) {
      return true;
    }
  }
  seenCache[seenIdx] = { senderID, packetID };
  seenIdx = (seenIdx + 1) % SEEN_CACHE_SIZE;
  return false;
}

// ============================================================
// RF SWITCH & LORA TX/RX
// ============================================================
void setRfSwitchTx() { digitalWrite(LORA_RF_SW, LOW); }
void setRfSwitchRx() { digitalWrite(LORA_RF_SW, HIGH); }

void startLoRaListening() {
  setRfSwitchRx();
  rxFlag = false;
  radio.startReceive();
}

void sendLoRaCommand(const CommandPacket &cmd) {
  setRfSwitchTx();
  int state = radio.transmit((uint8_t*)&cmd, sizeof(cmd));
  startLoRaListening();

  if (state == RADIOLIB_ERR_NONE) {
    Serial.printf("[LORA CMD TX] target=%u cmdID=%u type=%u arg=%u\n",
                  cmd.targetID, cmd.cmdID, cmd.cmdType, cmd.argValue);
  } else {
    Serial.print("[LORA CMD TX FAILED] ");
    Serial.println(state);
  }
}

void queueCommand(uint16_t targetID, uint8_t cmdType, uint8_t argValue) {
  CommandPacket cmd;
  cmd.msgType  = MSG_COMMAND;
  cmd.targetID = targetID;
  cmd.cmdID    = nextCmdID++;
  cmd.cmdType  = cmdType;
  cmd.argValue = argValue;

  // Send now (catches nodes that are in a listening window or charging mode)
  sendLoRaCommand(cmd);

  // Keep it so it is re-sent right after the node's next uplink
  for (uint8_t i = 0; i < MAX_PENDING_CMDS; i++) {
    if (!pendingCmds[i].active || pendingCmds[i].pkt.targetID == targetID) {
      pendingCmds[i] = { true, cmd, 2 };
      break;
    }
  }
}

void flushPendingCommandFor(uint16_t senderID) {
  for (uint8_t i = 0; i < MAX_PENDING_CMDS; i++) {
    if (pendingCmds[i].active && pendingCmds[i].pkt.targetID == senderID) {
      delay(40); // give the field node time to switch its RF switch to RX
      sendLoRaCommand(pendingCmds[i].pkt);
      if (--pendingCmds[i].retriesLeft == 0) {
        pendingCmds[i].active = false;
      }
      break;
    }
  }
}

// ============================================================
// ESP-NOW RECEIVE CALLBACK (nodes in charging mode)
// ============================================================
void onEspNowRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  if (len == sizeof(TelemetryPacket) && data[0] == MSG_TELEMETRY && !espNowHasPkt) {
    memcpy((void*)&espNowPktBuf, data, sizeof(TelemetryPacket));
    espNowHasPkt = true;
  }
}

// ============================================================
// TELEMETRY -> MQTT
// ============================================================
void publishTelemetryToMqtt(const TelemetryPacket &pkt, const char* linkSource, float rssi) {
  if (isDuplicateTelemetry(pkt.senderID, pkt.packetID)) {
    return;
  }

  char nodeStr[16];
  snprintf(nodeStr, sizeof(nodeStr), "NODE_%02u", pkt.senderID);

  // 1. Full telemetry -> sedrion/nodes/data (this is what the server stores)
  StaticJsonDocument<320> doc;
  doc["device_id"]  = pkt.senderID;
  doc["node_id"]    = nodeStr;
  doc["node_tag"]   = pkt.nodeTag;
  doc["packet_id"]  = pkt.packetID;
  doc["tof_mm"]     = pkt.tofMM;
  doc["rain"]       = pkt.rain;
  doc["battery_mv"] = pkt.batteryMV;
  doc["mode"]       = (pkt.mode == MODE_CHARGING) ? "charging" : "operational";
  doc["link"]       = linkSource;
  if (rssi != 0) doc["rssi"] = rssi;

  char payload[320];
  serializeJson(doc, payload);
  if (!mqtt.publish("sedrion/nodes/data", payload)) {
    Serial.println("[MQTT] publish FAILED (message too big or disconnected)");
  }

  // 2. Battery health -> sedrion/nodes/battery
  StaticJsonDocument<160> batDoc;
  batDoc["device_id"]  = pkt.senderID;
  batDoc["node_id"]    = nodeStr;
  batDoc["battery_mv"] = pkt.batteryMV;
  batDoc["mode"]       = (pkt.mode == MODE_CHARGING) ? "charging" : "operational";

  char batPayload[160];
  serializeJson(batDoc, batPayload);
  mqtt.publish("sedrion/nodes/battery", batPayload);

  Serial.printf("[%s -> MQTT] %s\n", linkSource, payload);

  // If a command is queued for this node, send it now
  flushPendingCommandFor(pkt.senderID);
}

// ============================================================
// MQTT DOWNLINK (dashboard -> gateway -> node)
// ============================================================
void onMqttMessage(char* topic, byte* payload, unsigned int length) {
  StaticJsonDocument<256> doc;
  DeserializationError err = deserializeJson(doc, payload, length);
  if (err) {
    Serial.print("[MQTT] JSON parse error: ");
    Serial.println(err.c_str());
    return;
  }

  uint16_t targetID = doc["device_id"] | 0;
  if (targetID == 0 && doc.containsKey("node_id")) {
    const char* nid = doc["node_id"]; // e.g. "NODE_03"
    if (nid && strncmp(nid, "NODE_", 5) == 0) {
      targetID = (uint16_t)atoi(nid + 5);
    }
  }
  if (targetID == 0) return;

  if (doc.containsKey("mode")) {
    const char* modeStr = doc["mode"];
    uint8_t targetMode = (strcmp(modeStr, "charging") == 0) ? MODE_CHARGING : MODE_OPERATIONAL;
    queueCommand(targetID, CMD_SET_MODE, targetMode);
  } else if (doc.containsKey("cmd")) {
    const char* cmdStr = doc["cmd"];
    if (strcmp(cmdStr, "READ_NOW") == 0) {
      queueCommand(targetID, CMD_READ_NOW, 0);
    }
  }
}

// ============================================================
// CONNECTIONS
// ============================================================
void ensureConnections() {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.print("[WiFi] Connecting to ");
    Serial.println(WIFI_SSID);
    WiFi.begin(WIFI_SSID, WIFI_PASS);
    while (WiFi.status() != WL_CONNECTED) {
      delay(500);
      Serial.print(".");
    }
    Serial.print("\n[WiFi] Connected, IP: ");
    Serial.println(WiFi.localIP());
  }

  while (!mqtt.connected()) {
    Serial.print("[MQTT] Connecting to ");
    Serial.print(MQTT_SERVER);
    Serial.print(":");
    Serial.print(MQTT_PORT);
    Serial.print("...");
    String clientId = "sedrion-gateway-" + String((uint32_t)ESP.getEfuseMac(), HEX);
    if (mqtt.connect(clientId.c_str())) {
      Serial.println("connected!");
      mqtt.subscribe("sedrion/nodes/mode");
      mqtt.subscribe("sedrion/nodes/cmd");
    } else {
      Serial.print("failed rc=");
      Serial.print(mqtt.state());
      Serial.println(" retrying in 2s...");
      delay(2000);
    }
  }
}

// ============================================================
// SETUP & LOOP
// ============================================================
void setup() {
  Serial.begin(115200);
  delay(2000);

  // --- LoRa first (fast, and fails loudly if wiring is wrong) ---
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

  // --- MQTT settings MUST be set BEFORE the first connect attempt ---
  // (setting them after ensureConnections() is what caused rc=-2 forever)
  mqtt.setServer(MQTT_SERVER, MQTT_PORT);
  mqtt.setCallback(onMqttMessage);
  mqtt.setBufferSize(512);

  WiFi.mode(WIFI_STA);
  ensureConnections();

  // ESP-NOW runs on the same channel the Wi-Fi connection ended up on
  if (esp_now_init() == ESP_OK) {
    esp_now_register_recv_cb(onEspNowRecv);
    Serial.println("[ESP-NOW] Receiver active");
  } else {
    Serial.println("[ESP-NOW] Init failed");
  }

  startLoRaListening();
  Serial.println("=== SEDRION GATEWAY READY ===");
}

void loop() {
  ensureConnections();
  mqtt.loop();

  // 1. Incoming LoRa packet
  if (rxFlag) {
    rxFlag = false;
    size_t len = radio.getPacketLength();
    Serial.printf("[RX] packet arrived: %u bytes (expected %u), RSSI %.1f dBm\n",
                  (unsigned)len, (unsigned)sizeof(TelemetryPacket), radio.getRSSI());
    if (len == sizeof(TelemetryPacket)) {
      TelemetryPacket pkt;
      int state = radio.readData((uint8_t*)&pkt, sizeof(pkt));
      float rssi = radio.getRSSI();
      if (state == RADIOLIB_ERR_NONE && pkt.msgType == MSG_TELEMETRY) {
        pkt.nodeTag[sizeof(pkt.nodeTag) - 1] = '\0';   // never trust bytes from the air
        publishTelemetryToMqtt(pkt, "LORA", rssi);
      }
    } else if (len > 0) {
      Serial.println("[RX] discarded: wrong size (sender is probably running an older sketch)");
      uint8_t discard[64];
      radio.readData(discard, min(len, sizeof(discard)));
    }
    startLoRaListening();
  }

  // 2. Incoming ESP-NOW packet (nodes in charging mode)
  if (espNowHasPkt) {
    TelemetryPacket pkt;
    memcpy(&pkt, (const void*)&espNowPktBuf, sizeof(TelemetryPacket));
    espNowHasPkt = false;
    pkt.nodeTag[sizeof(pkt.nodeTag) - 1] = '\0';
    publishTelemetryToMqtt(pkt, "ESPNOW", 0);
  }
}