'use strict';

/**
 * 平台存储适配层 —— npm 引擎包能在 Node / Electron / React Native 共用同一份代码的关键。
 *
 * 数据引擎里有 7 个同步 fs 调用（existsSync / readFileSync / writeFileSync /
 * renameSync / mkdirSync / statSync / unlinkSync）和 path.join/dirname/basename。
 * 桌面版和 CLI 直接用 Node 的 fs/path；React Native 没有这些模块，
 * 启动时调用 setBackend() 注入自己的实现即可，引擎代码一行不用改。
 *
 * 之所以用「稳定代理对象」而不是每次 require 时再取：
 *   `const fs = require('./storage').fs` 会在模块加载时固化引用，
 *   如果这里返回 getter，之后 setBackend() 就再也影响不到已经加载的模块。
 *   所以 fs / path 是稳定的代理，方法在调用瞬间才转发给当前 backend。
 */

// 静态 require 是为了让 Metro（React Native）能分析依赖图——它不接受 require(name)
// 这种动态调用。RN 构建时 fs/path 被 metro.config.js 映射成空 shim，下面会安全兜住。
let nodeFs = null;
let nodePath = null;
try {
  // eslint-disable-next-line global-require
  nodeFs = require('fs');
} catch {
  nodeFs = null;
}
try {
  // eslint-disable-next-line global-require
  nodePath = require('path');
} catch {
  nodePath = null;
}

let backend = null;

function getBackend() {
  return backend || { fs: nodeFs, path: nodePath };
}

/** 注入平台实现。需要的方法：fs.{existsSync,mkdirSync,readFileSync,renameSync,statSync,unlinkSync,writeFileSync}、path.{join,dirname,basename}。 */
function setBackend(next) {
  if (!next || typeof next !== 'object') throw new TypeError('存储后端必须是对象');
  backend = next;
}

function resetBackend() {
  backend = null;
}

const FS_METHODS = [
  'existsSync',
  'mkdirSync',
  'readFileSync',
  'renameSync',
  'statSync',
  'unlinkSync',
  'writeFileSync',
];

const fs = {};
for (const method of FS_METHODS) {
  fs[method] = (...args) => {
    const impl = getBackend().fs;
    if (!impl || typeof impl[method] !== 'function') {
      throw new Error(`[news-radar-engine] 当前存储后端不支持 fs.${method}`);
    }
    return impl[method](...args);
  };
}

const path = new Proxy(
  {},
  {
    get(_target, key) {
      const impl = getBackend().path;
      if (!impl || typeof impl[key] !== 'function') {
        throw new Error(`[news-radar-engine] 当前存储后端不支持 path.${String(key)}`);
      }
      return impl[key];
    },
  },
);

/** 给 Uint8Array 挂一个 toString，覆盖 latin1 / base64 / utf8 三种用到的编码。 */
function viewOf(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  Object.defineProperty(u8, 'toString', {
    enumerable: false,
    value(encoding = 'utf8') {
      if (encoding === 'latin1' || encoding === 'binary') {
        let out = '';
        for (const b of u8) out += String.fromCharCode(b);
        return out;
      }
      if (encoding === 'base64') {
        const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
        let out = '';
        for (let i = 0; i < u8.length; i += 3) {
          const a = u8[i];
          const b = u8[i + 1];
          const c = u8[i + 2];
          out += alphabet[a >> 2];
          out += alphabet[((a & 3) << 4) | ((b || 0) >> 4)];
          out += b === undefined ? '=' : alphabet[((b & 15) << 2) | ((c || 0) >> 6)];
          out += c === undefined ? '=' : alphabet[c & 63];
        }
        return out;
      }
      return typeof TextDecoder !== 'undefined'
        ? new TextDecoder('utf-8').decode(u8)
        : String.fromCharCode(...u8);
    },
  });
  return u8;
}

/** Buffer.from 的最小替身：RN 没有 Buffer，但引擎的 GBK/base64 分支需要它。 */
const buffer = {
  from(value, encoding) {
    const impl = getBackend().buffer;
    if (impl && typeof impl.from === 'function') return impl.from(value, encoding);
    if (typeof Buffer !== 'undefined') return Buffer.from(value, encoding);
    if (typeof value === 'string') {
      const bytes = [];
      for (const ch of value) {
        const cp = ch.codePointAt(0);
        if (cp < 0x80) bytes.push(cp);
        else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
        else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
        else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      }
      return viewOf(bytes);
    }
    return viewOf(value);
  },
};

/** UTF-8 字节长度。RN 没有 Buffer，这里提供可注入的替代。 */
function byteLength(value, _encoding) {
  const impl = getBackend();
  if (typeof impl.byteLength === 'function') return impl.byteLength(value);
  if (typeof Buffer !== 'undefined') return Buffer.byteLength(String(value), 'utf8');
  // 最后兜底：逐字符算 UTF-8 长度，够缓存体积守卫用。
  let n = 0;
  for (const ch of String(value)) {
    const cp = ch.codePointAt(0);
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

module.exports = {
  fs,
  path,
  buffer,
  byteLength,
  getBackend,
  setBackend,
  resetBackend,
  FS_METHODS,
};
