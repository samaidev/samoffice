// 隧道/网关注入：应用可能挂在 /<key>/ 子路径下（例如 aitun 的
// https://aitun.cc/<key>/?token=...）。用绝对路径 /assets、/vendor、/api
// 会被打到网关根，返回 401 JSON。这里统一按“当前页面目录”做相对解析。

/** 当前页面所在目录，去掉结尾斜杠；页面在根目录时返回 origin。 */
export function appBase(): string {
  return new URL('.', document.baseURI).href.replace(/\/+$/, '')
}

/** public/vendor 下的资源绝对 URL。 */
export function vendorUrl(file: string): string {
  return new URL('vendor/' + file.replace(/^\/+/, ''), document.baseURI).href
}
