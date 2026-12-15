/**
 * 干净脚本：注释 / 字符串 / 模板字面量里出现违规片段，**不应**被报出来。
 */

// 这里提到 wx.getStorageSync 与 document.title，只是注释。
const NOTE = 'wx.getStorageSync 与 document.title 只是字符串';
const TEMPLATE = `eval( 与 window.location 都只是模板文本`;
const PATTERN = /wx\.getStorageSync/;

export function describe(): string {
  return `${NOTE}|${TEMPLATE}|${PATTERN.source}`;
}
