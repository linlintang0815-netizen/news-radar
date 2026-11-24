'use strict';

/**
 * RN 里没有 Node 的 fs/path。引擎的 storage.js 会静态 require 它们（Metro 要求），
 * 这里映射成一个空模块，运行时由 setBackend 注入真正的实现。
 * 空对象即可：storage.js 用 try/catch 包住，拿不到就走注入的 backend。
 */
module.exports = {};
