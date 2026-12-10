// 请求来源判定。只做概率标记，不拦截；原因写入 bot_reason，便于事后清洗。
// 判定顺序：UA 为空 → 脚本 UA → 已知机器人 UA → webdriver → 缺少 Fetch Metadata。

const SCRIPT_UA_RE =
  /\b(curl|wget|python-requests|python-urllib|aiohttp|httpx|axios|node-fetch|undici|okhttp|go-http-client|java|scrapy|libwww-perl|httpclient|postmanruntime|insomnia|sqlmap|nuclei|nikto|zaproxy|nmap|masscan|gobuster|dirbuster|ffuf|hydra|zgrab)\b/i;

const BOT_UA_RE =
  /bot\b|crawler|spider|crawling|slurp|headlesschrome|phantomjs|bingpreview|facebookexternalhit|embedly|quora link preview|pinterest|vkshare|w3c_validator|whatsapp|telegrambot|discordbot|applebot|petalbot|yandex|baiduspider|semrush|ahrefs|bytespider|gptbot|claudebot|ccbot|perplexitybot|uptimerobot|pingdom|statuscake|site24x7|datadog\/synthetics|newrelic\/synthetics|betteruptime|freshping|checkly/i;

const MIN_UA_LENGTH = 12;

/**
 * @param {{ userAgent: string, headers: Headers, webdriver?: boolean, fetchMetadataCheck?: boolean }} input
 * @returns {string|null} 判定原因，null 表示未发现异常
 */
export function classifyBot({ userAgent, headers, webdriver = false, fetchMetadataCheck = true }) {
  const ua = String(userAgent || '');

  if (!ua) return 'ua:empty';
  if (SCRIPT_UA_RE.test(ua)) return 'ua:script';
  if (BOT_UA_RE.test(ua)) return 'ua:bot';
  if (webdriver === true) return 'webdriver';
  if (ua.length < MIN_UA_LENGTH) return 'ua:short';

  if (fetchMetadataCheck) {
    const hasSite = headers.get('sec-fetch-site');
    const hasMode = headers.get('sec-fetch-mode');
    if (!hasSite && !hasMode) return 'no-fetch-metadata';
  }

  return null;
}
