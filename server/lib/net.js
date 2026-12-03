import fs from 'node:fs';
import os from 'node:os';

/**
 * /proc/net/route からデフォルトゲートウェイを取得する。
 * スマホのテザリングに接続している場合、ゲートウェイ＝スマホのIPアドレスになる。
 */
export function getDefaultGateways() {
  let text = '';
  try {
    text = fs.readFileSync('/proc/net/route', 'utf8');
  } catch {
    return [];
  }
  const rows = text.trim().split('\n').slice(1);
  const result = [];
  for (const row of rows) {
    const [iface, dest, gw, flags, , , metric] = row.trim().split(/\s+/);
    if (dest !== '00000000') continue;
    // RTF_UP(0x1) | RTF_GATEWAY(0x2)
    if ((parseInt(flags, 16) & 0x3) !== 0x3) continue;
    result.push({ iface, gateway: hexToIp(gw), metric: Number(metric) || 0 });
  }
  return result.sort((a, b) => a.metric - b.metric);
}

function hexToIp(hex) {
  // リトルエンディアンの16進表記
  const n = parseInt(hex, 16);
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff].join('.');
}

export function getIPv4Addresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ iface: name, address: a.address });
    }
  }
  return out;
}

function isWireless(iface) {
  try {
    return fs.existsSync(`/sys/class/net/${iface}/wireless`) || fs.existsSync(`/sys/class/net/${iface}/phy80211`);
  } catch {
    return false;
  }
}

function isUsbTether(iface) {
  // USBテザリング（rndis/cdc_ncm）は usb0 や enx... として現れる
  try {
    const link = fs.readlinkSync(`/sys/class/net/${iface}/device/driver`);
    return /rndis|cdc_ncm|cdc_ether|ipheth/.test(link);
  } catch {
    return /^usb\d|^enx/.test(iface);
  }
}

export function getNetworkInfo() {
  const gws = getDefaultGateways();
  const primary = gws[0] || null;
  let kind = 'none';
  if (primary) kind = isUsbTether(primary.iface) ? 'usb-tether' : isWireless(primary.iface) ? 'wifi' : 'wired';
  return {
    gateway: primary ? primary.gateway : '',
    iface: primary ? primary.iface : '',
    kind,
    addresses: getIPv4Addresses()
  };
}
