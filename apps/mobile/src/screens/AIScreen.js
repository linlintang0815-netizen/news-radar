'use strict';

/**
 * 移动端 AI：走 OpenAI 兼容 Chat Completions，只用 RN 原生 fetch。
 * 不复用 packages/engine/lib/ai.js —— 那条链路依赖 Node crypto，RN 里没有。
 * API Key 只存 AsyncStorage，不进代码仓库。
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  View, Text, ScrollView, TextInput, TouchableOpacity, ActivityIndicator, KeyboardAvoidingView, Platform,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getFeed, getSector, getHotpool, fetchQuotes } from '../engine';
import { Card } from '../components';

const CONF_KEY = 'nr:ai-config';
const DEFAULT_CONF = {
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  apiKey: '',
};
const WATCH_KEY = 'nr:watchlist';

export default function AIScreen({ styles }) {
  const [conf, setConf] = useState(DEFAULT_CONF);
  const [showConf, setShowConf] = useState(false);
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    (async () => {
      try {
        const raw = await AsyncStorage.getItem(CONF_KEY);
        if (raw) setConf({ ...DEFAULT_CONF, ...JSON.parse(raw) });
      } catch { /* ignore */ }
    })();
  }, []);

  const saveConf = async () => {
    try { await AsyncStorage.setItem(CONF_KEY, JSON.stringify(conf)); } catch { /* ignore */ }
    setShowConf(false);
  };

  const buildSnapshot = useCallback(async () => {
    // AI 可能是第一个打开的页：先把三块端侧数据补齐，别把空快照发给模型。
    try {
      const feed = getFeed();
      if (!feed.status().itemCount) await feed.poll();
    } catch { /* 首刷失败就继续用现有快照 */ }
    try {
      const sector = getSector();
      if (!sector.status().pollCount) await sector.poll({ force: false });
    } catch { /* 同上 */ }
    try {
      const hot = getHotpool();
      if (!hot.status().pollCount) await hot.poll({ force: false });
    } catch { /* 同上 */ }

    const parts = [];
    try {
      const items = getFeed().snapshot(20) || [];
      parts.push(`【快讯】\n${items.slice(0, 20).map((i) => `- ${i.time || ''} ${i.title || i.text || i.content || ''}`).join('\n')}`);
    } catch (e) {
      parts.push('【快讯】不可用');
    }
    try {
      const res = await getSector().list({ kind: 'concept', limit: 10 });
      const rows = (res.tab && res.tab.rows) || [];
      parts.push(`【板块涨幅前10】${rows.map((r) => `${r.name} ${r.changePct}%`).join('、') || '—'}`);
    } catch (e) {
      parts.push('【板块】不可用');
    }
    try {
      const d = getHotpool().list({});
      const p = (d && d.payload) || {};
      parts.push(`【热点】涨停 ${p.counts?.limitUp ?? '—'} / 龙虎榜 ${p.counts?.billboard ?? '—'} / 连板高度 ${p.ladder?.tiers?.[0]?.lianban ?? '—'}板`);
    } catch (e) {
      parts.push('【热点】不可用');
    }
    try {
      const raw = await AsyncStorage.getItem(WATCH_KEY);
      const codes = raw ? JSON.parse(raw) : [];
      if (Array.isArray(codes) && codes.length) {
        const entries = codes.map((key) => {
          const m = /^(sh|sz|bj|hk|us)(.+)$/i.exec(key);
          return m ? { key, market: m[1].toLowerCase(), code: m[2] } : { key };
        });
        const r = await fetchQuotes(entries, 8000);
        parts.push(`【自选行情】${(r.quotes || []).map((q) => `${q.name || q.key} ${q.price ?? '—'} ${q.changePct ?? '—'}%`).join('、') || '—'}`);
      }
    } catch (e) {
      parts.push('【自选行情】不可用');
    }
    return parts.join('\n\n');
  }, []);

  const ask = useCallback(async (question, { brief = false } = {}) => {
    if (!conf.apiKey) {
      setError('请先在「接口设置」里填 API Key');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const snapshot = await buildSnapshot();
      const history = brief ? [] : messages.slice(-8).map((m) => ({ role: m.role, content: m.text }));
      const prompt = brief
        ? '你是 A 股盘面助理。基于下面的端侧快照，生成一份简短的盘面简报：大盘情绪、强势板块、连板高度、自选股表现、需要关注的风险。用中文，条目化，不要编造快照里没有的数据。'
        : '你是 A 股盘面助理。只依据下面的端侧快照回答，不要编造快照里没有的数据。用中文，简洁。';
      const res = await fetch(`${String(conf.baseUrl).replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${conf.apiKey}`,
        },
        body: JSON.stringify({
          model: conf.model,
          messages: [
            { role: 'system', content: `${prompt}\n\n==== 端侧快照 ====\n${snapshot}` },
            ...history,
            { role: 'user', content: question },
          ],
          temperature: 0.2,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
      const text = data?.choices?.[0]?.message?.content || '（模型返回空内容）';
      setMessages((prev) => [
        ...prev,
        { role: 'user', text: question },
        { role: 'assistant', text },
      ]);
    } catch (e) {
      setError(`调用失败：${e && e.message ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  }, [conf, messages, buildSnapshot]);

  return (
    <KeyboardAvoidingView style={styles.container} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={styles.header}>
        <Text style={styles.title}>AI 盘面</Text>
        <Text style={styles.subtitle}>端侧快照 + 自建/兼容模型 · Key 只存本机</Text>
        <View style={styles.chipRow}>
          <TouchableOpacity style={styles.button} onPress={() => setShowConf((v) => !v)}>
            <Text style={styles.buttonText}>{showConf ? '收起设置' : '接口设置'}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.button} disabled={busy} onPress={() => ask('请生成本次盘面简报。', { brief: true })}>
            <Text style={styles.buttonText}>{busy ? '生成中…' : '生成简报'}</Text>
          </TouchableOpacity>
        </View>
      </View>
      {showConf ? (
        <Card style={styles.card}>
          <Text style={styles.meta}>Base URL（OpenAI 兼容）</Text>
          <TextInput style={styles.searchInput} value={conf.baseUrl} onChangeText={(v) => setConf({ ...conf, baseUrl: v })} autoCapitalize="none" />
          <Text style={styles.meta}>模型</Text>
          <TextInput style={styles.searchInput} value={conf.model} onChangeText={(v) => setConf({ ...conf, model: v })} autoCapitalize="none" />
          <Text style={styles.meta}>API Key</Text>
          <TextInput style={styles.searchInput} value={conf.apiKey} onChangeText={(v) => setConf({ ...conf, apiKey: v })} secureTextEntry autoCapitalize="none" />
          <TouchableOpacity style={[styles.button, { marginTop: 10 }]} onPress={saveConf}>
            <Text style={styles.buttonText}>保存设置</Text>
          </TouchableOpacity>
        </Card>
      ) : null}
      {error ? <Text style={[styles.meta, { color: '#b45309', marginHorizontal: 12 }]}>{error}</Text> : null}
      <ScrollView style={styles.list}>
        {messages.length === 0 ? (
          <Empty text="点「生成简报」开始，或在下面提问" />
        ) : messages.map((m, i) => (
          <Card key={i} style={styles.card}>
            <Text style={[styles.meta, { fontWeight: '600' }]}>{m.role === 'user' ? '我' : 'AI'}</Text>
            <Text style={{ fontSize: 14, lineHeight: 21, color: '#1f2937' }}>{m.text}</Text>
          </Card>
        ))}
        {busy ? <ActivityIndicator style={{ marginTop: 16 }} /> : null}
      </ScrollView>
      <View style={[styles.searchRow, { borderTopWidth: 1, borderTopColor: '#e8ecf1' }]}>
        <TextInput
          style={styles.searchInput}
          placeholder="追问，如：哪些板块最强？"
          value={input}
          onChangeText={setInput}
          onSubmitEditing={() => { if (!busy && input.trim()) { const q = input.trim(); setInput(''); ask(q); } }}
        />
        <TouchableOpacity
          style={styles.button}
          disabled={busy || !input.trim()}
          onPress={() => { const q = input.trim(); setInput(''); ask(q); }}
        >
          <Text style={styles.buttonText}>发送</Text>
        </TouchableOpacity>
      </View>
    </KeyboardAvoidingView>
  );
}

function Empty({ text }) {
  return <View style={{ padding: 40, alignItems: 'center' }}><Text style={{ color: '#9ca3af', fontSize: 14 }}>{text}</Text></View>;
}
