// lib/net-address.js
// Network-address helpers shared by route trust, provider URL policy and the
// download guard (#474, #599, #606). Extracted from security.js so each module
// stays within the project line standard.

/**
 * Normalizes IPv4-mapped IPv6 literals to dotted IPv4 (#599).
 *
 * WHATWG URL serializes `::ffff:127.0.0.1` as the hexadecimal `[::ffff:7f00:1]`,
 * so the textual `::ffff:` prefix alone is not enough to unwrap mapped
 * addresses. Both decimal (`::ffff:a.b.c.d`) and hexadecimal
 * (`::ffff:xxxx:xxxx`) forms are converted here so loopback / private LAN /
 * cloud-metadata checks cannot be bypassed with the hex form.
 *
 * @param {string} value Hostname or IP literal, optionally bracketed
 * @returns {string} Dotted IPv4 for mapped addresses, otherwise the normalized input
 */
export function normalizeIpLiteral(value) {
  if (!value || typeof value !== 'string') return ''
  const address = value.trim().toLowerCase().replace(/^\[|\]$/g, '')
  const mappedDecimal = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)
  if (mappedDecimal) return mappedDecimal.slice(1).join('.')
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(address)
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16)
    const lo = parseInt(mappedHex[2], 16)
    return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`
  }
  return address
}

/**
 * Strict loopback address verification.
 * Supports:
 * - 'localhost' and RFC 6761 reserved '.localhost' TLD (e.g. 'sub.localhost')
 * - IPv6 loopback '::1'
 * - Strict IPv4 loopback 127.0.0.0/8 (anchored ^ and $, valid octets 0..255)
 * - IPv6-mapped IPv4 loopback '::ffff:127.x.x.x' (decimal and hex forms)
 *
 * Explicitly rejects prefix-matched hostnames such as 127.0.0.1.evil.com.
 */
export function isLoopbackAddress(value) {
  if (!value || typeof value !== 'string') return false
  const address = normalizeIpLiteral(value)
  if (
    address === 'localhost' ||
    address === 'localhost.' ||
    address === '::1' ||
    address.endsWith('.localhost') ||
    address.endsWith('.localhost.')
  ) {
    return true
  }
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)
  if (!m) return false
  const o = [Number(m[1]), Number(m[2]), Number(m[3])]
  return o.every((n) => n >= 0 && n <= 255)
}

/**
 * Strict private LAN address verification.
 * Supports:
 * - 10.0.0.0/8 (10.0.0.0 - 10.255.255.255)
 * - 100.64.0.0/10 (100.64.0.0 - 100.127.255.255, RFC 6598 / Tailscale)
 * - 172.16.0.0/12 (172.16.0.0 - 172.31.255.255)
 * - 192.168.0.0/16 (192.168.0.0 - 192.168.255.255)
 * - 169.254.0.0/16 (link-local)
 * - IPv6-mapped IPv4 equivalents (::ffff:...)
 * - IPv6 ULA (fc00::/7) and link-local (fe80::/10)
 *
 * Explicitly rejects prefix-matched hostnames such as 10.evil.com,
 * 192.168.evil.com, 172.16.evil.com, 10.0.0.1.nip.io.
 */
export function isPrivateLanAddress(value) {
  if (!value || typeof value !== 'string') return false
  const address = normalizeIpLiteral(value)
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)
  if (m) {
    const o = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
    if (o.some((n) => n < 0 || n > 255)) return false
    if (o[0] === 10) return true
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true
    if (o[0] === 192 && o[1] === 168) return true
    if (o[0] === 169 && o[1] === 254) return true
    return false
  }

  // IPv6 ULA (fc00::/7) or link-local (fe80::/10)
  if (/^(fc|fd)[0-9a-f]{2}:/i.test(address) || /^fe80:/i.test(address)) {
    return true
  }

  return false
}

/**
 * Strict unspecified-address verification (#644).
 * Blocks the wildcard addresses that can route to the local host on many
 * platforms (`0.0.0.0`, `::`, and the expanded IPv6 spelling).
 */
export function isUnspecifiedAddress(value) {
  if (!value || typeof value !== 'string') return false
  const address = normalizeIpLiteral(value)
  return (
    address === '0.0.0.0' ||
    address === '::' ||
    address === '0:0:0:0:0:0:0:0' ||
    address === '::ffff:0.0.0.0'
  )
}

/**
 * Safely extracts hostname without port or IPv6 brackets from Host header or authority string.
 */
export function extractHostName(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return ''
  const trimmed = hostHeader.trim()
  try {
    const url = new URL(`http://${trimmed}`)
    return url.hostname.replace(/^\[|\]$/g, '')
  } catch (_err) {
    return trimmed.replace(/^\[|\]$/g, '').split(':')[0] || ''
  }
}

/**
 * Safely extracts remote IP address from request socket or connection (#474).
 * Strips IPv6-mapped IPv4 prefix if present.
 */
export function getClientIp(req) {
  if (!req) return ''
  const socket = req.socket || req.connection
  const raw = socket?.remoteAddress
  if (!raw || typeof raw !== 'string') return ''
  return normalizeIpLiteral(raw)
}

export const CLOUD_METADATA_IPS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
])
