/**
 * pi-serial — Hardware/IoT Interface
 * 
 * List serial ports, send/receive data, monitor devices, log sessions.
 * Talk to Arduinos, ESP32s, Raspberry Pi Picos, 3D printers, CNC machines.
 * 
 * /serial ports              → list available serial ports
 * /serial monitor <port>     → monitor incoming data
 * /serial send <port> <data> → send data to a port
 * /serial devices             → known device profiles
 * /serial log                 → show session log
 * 
 * Tools: serial_ports, serial_send, serial_monitor
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { existsSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { execSync } from "node:child_process";

const SERIAL_DIR = join(homedir(), ".pi", "serial");
const LOG_FILE = join(SERIAL_DIR, "session.jsonl");
const DEVICES_FILE = join(SERIAL_DIR, "devices.json");
const RST = "\x1b[0m", B = "\x1b[1m", D = "\x1b[2m";
const GREEN = "\x1b[32m", RED = "\x1b[31m", YELLOW = "\x1b[33m", CYAN = "\x1b[36m", MAGENTA = "\x1b[35m";

interface SerialPort {
  path: string;
  manufacturer?: string;
  vendorId?: string;
  productId?: string;
  serialNumber?: string;
  description?: string;
}

interface DeviceProfile {
  name: string;
  vid?: string;       // USB Vendor ID
  pid?: string;       // USB Product ID
  baudRate: number;
  description: string;
  commands?: Record<string, string>;
}

const DEFAULT_DEVICES: DeviceProfile[] = [
  { name: "Arduino Uno", vid: "2341", pid: "0043", baudRate: 9600, description: "ATmega328P", commands: { reset: "R", status: "S" } },
  { name: "Arduino Mega", vid: "2341", pid: "0042", baudRate: 9600, description: "ATmega2560" },
  { name: "ESP32", vid: "10C4", pid: "EA60", baudRate: 115200, description: "CP2102 USB-UART", commands: { reset: "AT+RST", version: "AT+GMR" } },
  { name: "ESP8266", vid: "1A86", pid: "7523", baudRate: 115200, description: "CH340 USB-UART" },
  { name: "Raspberry Pi Pico", vid: "2E8A", pid: "0005", baudRate: 115200, description: "RP2040" },
  { name: "STM32 (ST-Link)", vid: "0483", pid: "374B", baudRate: 115200, description: "ST-LINK/V2.1" },
  { name: "FTDI Adapter", vid: "0403", pid: "6001", baudRate: 9600, description: "FT232R" },
  { name: "3D Printer (Marlin)", vid: "1A86", pid: "7523", baudRate: 250000, description: "Marlin firmware", commands: { home: "G28", status: "M105", position: "M114", info: "M115" } },
  { name: "GPS Module", vid: "1546", pid: "01A7", baudRate: 9600, description: "u-blox GNSS" },
  { name: "LoRa Module", vid: "10C4", pid: "EA60", baudRate: 9600, description: "SX1276/78" },
];

function ensureDir() {
  if (!existsSync(SERIAL_DIR)) mkdirSync(SERIAL_DIR, { recursive: true });
}

function serialLog(entry: Record<string, any>) {
  ensureDir();
  appendFileSync(LOG_FILE, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n");
}

function loadDevices(): DeviceProfile[] {
  ensureDir();
  if (!existsSync(DEVICES_FILE)) {
    writeFileSync(DEVICES_FILE, JSON.stringify(DEFAULT_DEVICES, null, 2));
    return DEFAULT_DEVICES;
  }
  try { return JSON.parse(readFileSync(DEVICES_FILE, "utf-8")); } catch { return DEFAULT_DEVICES; }
}

function getLogEntries(limit = 50): any[] {
  if (!existsSync(LOG_FILE)) return [];
  const lines = readFileSync(LOG_FILE, "utf-8").trim().split("\n").filter(Boolean);
  return lines.slice(-limit).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function detectPorts(): SerialPort[] {
  const ports: SerialPort[] = [];
  const platform = process.platform;

  try {
    if (platform === "win32") {
      // Windows: use WMIC or PowerShell
      const out = execSync(`powershell -Command "[System.IO.Ports.SerialPort]::GetPortNames() | ForEach-Object { $p=$_; Get-CimInstance Win32_PnPEntity | Where-Object { $_.Name -like \\"*$p*\\" } | Select-Object @{N='Port';E={$p}}, Name, DeviceID, Manufacturer } | ConvertTo-Json"`, { encoding: "utf-8", timeout: 8000 });
      try {
        const devices = JSON.parse(out);
        const arr = Array.isArray(devices) ? devices : [devices];
        for (const dev of arr) {
          if (!dev?.Name) continue;
          const comMatch = dev.Name.match(/\(COM(\d+)\)/);
          if (comMatch) {
            const vidMatch = dev.DeviceID?.match(/VID_([0-9A-F]+)/i);
            const pidMatch = dev.DeviceID?.match(/PID_([0-9A-F]+)/i);
            ports.push({
              path: `COM${comMatch[1]}`,
              description: dev.Name,
              manufacturer: dev.Manufacturer || undefined,
              vendorId: vidMatch?.[1],
              productId: pidMatch?.[1],
            });
          }
        }
      } catch {}
    } else {
      // Linux/Mac: check /dev/tty*
      const devs = execSync("ls /dev/tty{USB,ACM,S}* 2>/dev/null || true", { encoding: "utf-8" });
      for (const line of devs.trim().split("\n").filter(Boolean)) {
        ports.push({ path: line.trim() });
      }
    }
  } catch {}

  return ports;
}

function identifyDevice(port: SerialPort, devices: DeviceProfile[]): DeviceProfile | null {
  if (!port.vendorId || !port.productId) return null;
  return devices.find(d =>
    d.vid?.toUpperCase() === port.vendorId?.toUpperCase() &&
    d.pid?.toUpperCase() === port.productId?.toUpperCase()
  ) || null;
}

export default function (pi: ExtensionAPI) {
  ensureDir();

  pi.registerCommand("serial", {
    description: "Hardware/IoT: /serial ports|monitor|send|devices|log",
    handler: async (args, ctx) => {
      const parts = (args || "").trim().split(/\s+/);
      const cmd = parts[0] || "ports";

      if (cmd === "ports") {
        const ports = detectPorts();
        const devices = loadDevices();
        if (!ports.length) {
          return `${YELLOW}No serial ports detected.${RST}\n${D}Connect a USB device and try again.${RST}`;
        }
        let out = `${B}${CYAN}🔌 Serial Ports${RST}\n\n`;
        for (const port of ports) {
          const device = identifyDevice(port, devices);
          out += `  ${GREEN}${port.path}${RST}`;
          if (port.description) out += ` — ${port.description}`;
          out += "\n";
          if (port.vendorId) out += `    ${D}VID:${port.vendorId} PID:${port.productId || "?"}${RST}`;
          if (port.manufacturer) out += ` ${D}(${port.manufacturer})${RST}`;
          out += "\n";
          if (device) {
            out += `    ${MAGENTA}→ Identified: ${device.name}${RST} ${D}(${device.baudRate} baud)${RST}\n`;
            if (device.commands) {
              out += `    ${D}Commands: ${Object.entries(device.commands).map(([k, v]) => `${k}=${v}`).join(", ")}${RST}\n`;
            }
          }
          out += "\n";
        }
        return out;
      }

      if (cmd === "monitor") {
        const port = parts[1];
        const baud = parts[2] || "9600";
        if (!port) return `${YELLOW}Usage:${RST} /serial monitor <port> [baudRate]\nExample: /serial monitor COM3 115200`;
        serialLog({ action: "monitor_start", port, baudRate: baud });
        return `${CYAN}To monitor ${port} at ${baud} baud, run:${RST}\n\n` +
          `  ${B}PowerShell:${RST}\n` +
          `    $port = new-Object System.IO.Ports.SerialPort ${port},${baud},None,8,one\n` +
          `    $port.Open(); while($true) { $port.ReadLine() }\n\n` +
          `  ${B}Python:${RST}\n` +
          `    python -c "import serial; s=serial.Serial('${port}',${baud}); [print(s.readline().decode()) for _ in iter(int,1)]"\n\n` +
          `  ${B}PlatformIO:${RST}\n` +
          `    pio device monitor -p ${port} -b ${baud}`;
      }

      if (cmd === "send") {
        const port = parts[1];
        const data = parts.slice(2).join(" ");
        if (!port || !data) return `${YELLOW}Usage:${RST} /serial send <port> <data>\nExample: /serial send COM3 G28`;
        serialLog({ action: "send", port, data });
        return `${CYAN}To send "${data}" to ${port}:${RST}\n\n` +
          `  ${B}PowerShell:${RST}\n` +
          `    $port = new-Object System.IO.Ports.SerialPort ${port},9600,None,8,one\n` +
          `    $port.Open(); $port.WriteLine("${data}"); $port.Close()\n\n` +
          `  ${B}Python:${RST}\n` +
          `    python -c "import serial; s=serial.Serial('${port}',9600); s.write(b'${data}\\n'); print(s.readline().decode()); s.close()"`;
      }

      if (cmd === "devices") {
        const devices = loadDevices();
        let out = `${B}${CYAN}📋 Known Device Profiles${RST} (${devices.length})\n\n`;
        for (const d of devices) {
          out += `  ${B}${d.name}${RST} ${D}(${d.description})${RST}\n`;
          out += `    VID:${d.vid || "?"} PID:${d.pid || "?"} @ ${d.baudRate} baud\n`;
          if (d.commands) {
            out += `    ${D}Commands: ${Object.entries(d.commands).map(([k, v]) => `${k}=${v}`).join(", ")}${RST}\n`;
          }
          out += "\n";
        }
        out += `${D}Add custom devices to ~/.pi/serial/devices.json${RST}`;
        return out;
      }

      if (cmd === "log") {
        const entries = getLogEntries(20);
        if (!entries.length) return `${YELLOW}No serial activity logged yet.${RST}`;
        let out = `${B}${CYAN}📝 Serial Log${RST} (last ${entries.length})\n\n`;
        for (const e of entries) {
          out += `  ${D}${(e.ts || "").slice(0, 19)}${RST} ${e.action} ${e.port || ""} ${e.data || ""}\n`;
        }
        return out;
      }

      // Default: show quick status
      const ports = detectPorts();
      return `${B}${CYAN}🔌 Serial/IoT${RST}\n  Ports detected: ${GREEN}${ports.length}${RST}\n  Device profiles: ${loadDevices().length}\n\n  ${D}Commands: /serial ports | devices | monitor <port> | send <port> <data> | log${RST}`;
    }
  });

  pi.registerTool({
    name: "serial_ports",
    description: "List available serial/COM ports with device identification. Detects Arduinos, ESP32s, 3D printers, GPS modules.",
    parameters: Type.Object({}),
    execute: async () => {
      const ports = detectPorts();
      const devices = loadDevices();
      return JSON.stringify(ports.map(p => ({
        ...p,
        identified: identifyDevice(p, devices)?.name || null,
        suggestedBaud: identifyDevice(p, devices)?.baudRate || 9600,
      })), null, 2);
    }
  });

  pi.registerTool({
    name: "serial_send",
    description: "Generate command to send data to a serial port. Returns the shell command to execute.",
    parameters: Type.Object({
      port: Type.String({ description: "Serial port (e.g., COM3, /dev/ttyUSB0)" }),
      data: Type.String({ description: "Data to send (e.g., G28 for 3D printer home, AT for modem)" }),
      baudRate: Type.Optional(Type.Number({ description: "Baud rate (default: 9600)" })),
    }),
    execute: async (_toolCallId, params) => {
      const baud = params.baudRate || 9600;
      serialLog({ action: "send_tool", port: params.port, data: params.data, baudRate: baud });
      return `To send "${params.data}" to ${params.port} at ${baud} baud:\n` +
        `python -c "import serial; s=serial.Serial('${params.port}',${baud}); s.write(b'${params.data}\\n'); print(s.readline().decode()); s.close()"`;
    }
  });

  pi.registerTool({
    name: "serial_monitor",
    description: "Generate command to monitor a serial port. Returns the shell command to execute for continuous reading.",
    parameters: Type.Object({
      port: Type.String({ description: "Serial port (e.g., COM3, /dev/ttyUSB0)" }),
      baudRate: Type.Optional(Type.Number({ description: "Baud rate (default: 9600)" })),
      timeout: Type.Optional(Type.Number({ description: "Read timeout in seconds (default: 10)" })),
    }),
    execute: async (_toolCallId, params) => {
      const baud = params.baudRate || 9600;
      const timeout = params.timeout || 10;
      serialLog({ action: "monitor_tool", port: params.port, baudRate: baud });
      return `To monitor ${params.port} at ${baud} baud for ${timeout}s:\n` +
        `python -c "import serial,time; s=serial.Serial('${params.port}',${baud},timeout=1); t=time.time()\nwhile time.time()-t<${timeout}: d=s.readline().decode().strip()\nif d: print(d)\ns.close()"`;
    }
  });
}
