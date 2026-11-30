'use strict';

import React, { useCallback, useState } from 'react';
import { View, Text, FlatList, RefreshControl, ActivityIndicator, TextInput, TouchableOpacity } from 'react-native';
import { getHotpool } from '../engine';
import { Card, ChangeText, Chip, Empty } from '../components';

const TABS = [
  { key: 'pool', label: '涨停池' },
  { key: 'ladder', label: '连板梯队' },
  { key: 'billboard', label: '龙虎榜' },
  { key: 'sentiment', label: '情绪' },
];

export default function HotpoolScreen({ styles }) {
  const [tab, setTab] = useState('pool');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [expanded, setExpanded] = useState({});

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const hot = getHotpool();
      await hot.poll({ force: true });
      setData(hot.list({}));
      setLoaded(true);
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    load();
  }, [load]);

  const payload = (data && data.payload) || {};
  // 引擎给的是 { pool: {stocks}, billboard: {rows} }，不是裸数组。
  const poolRows = Array.isArray(payload.pool) ? payload.pool : ((payload.pool && payload.pool.stocks) || []);
  const billboardRows = Array.isArray(payload.billboard) ? payload.billboard : ((payload.billboard && payload.billboard.rows) || []);
  let items = [];
  if (tab === 'pool') items = poolRows;
  if (tab === 'billboard') items = billboardRows;
  if (tab === 'sentiment' || tab === 'ladder') items = [];

  const q = query.trim();
  if (q) items = items.filter((r) => (r.name || '').includes(q) || String(r.code || '').includes(q));

  const renderPool = ({ item }) => (
    <Card style={styles.card}>
      <View style={styles.row}>
        <Text style={styles.name}>{item.name || item.code}</Text>
        <ChangeText value={item.changePct} style={styles.num} />
      </View>
      <Text style={styles.meta}>
        {item.code || ''}{item.stat ? ` · ${item.stat}` : ''}
        {item.reason ? ` · ${item.reason}` : ''}
      </Text>
    </Card>
  );

  const money = (v) => {
    const n = Number(v) || 0;
    const a = Math.abs(n);
    if (a >= 1e8) return `${(n / 1e8).toFixed(2)}亿`;
    if (a >= 1e4) return `${(n / 1e4).toFixed(0)}万`;
    return n.toFixed(0);
  };

  const renderBillboard = ({ item, index }) => {
    const key = String(item.code || item.tradeId || index);
    const open = expanded[key] === true;
    const buy = (item.buySeats || []).slice().sort((a, b) => (Number(b.net) || 0) - (Number(a.net) || 0));
    const sell = (item.sellSeats || []).slice().sort((a, b) => (Number(a.net) || 0) - (Number(b.net) || 0));
    const hasSeats = buy.length > 0 || sell.length > 0;
    return (
      <Card style={styles.card}>
        <TouchableOpacity onPress={() => hasSeats && setExpanded((s) => ({ ...s, [key]: !open }))} disabled={!hasSeats}>
          <View style={styles.row}>
            <Text style={styles.name}>{item.name || item.code || '—'}</Text>
            <ChangeText value={item.changePct} style={styles.num} />
          </View>
          <Text style={styles.meta}>
            {item.code || ''}{item.stat ? ` · ${item.stat}` : ''}
            {item.reason ? ` · ${item.reason}` : ''}
            {hasSeats ? ` · 席位 ${buy.length + sell.length}${open ? '（收起）' : '（展开）'}` : ''}
          </Text>
        </TouchableOpacity>
        {open && (
          <View style={{ marginTop: 8 }}>
            {buy.slice(0, 6).map((s) => (
              <View key={`b-${s.deptCode || s.dept}`} style={styles.row}>
                <Text style={styles.meta}>买 · {s.dept}</Text>
                <Text style={styles.meta}>净 {money(s.net)}</Text>
              </View>
            ))}
            {sell.slice(0, 6).map((s) => (
              <View key={`s-${s.deptCode || s.dept}`} style={styles.row}>
                <Text style={styles.meta}>卖 · {s.dept}</Text>
                <Text style={styles.meta}>净 {money(s.net)}</Text>
              </View>
            ))}
          </View>
        )}
      </Card>
    );
  };

  const renderLadder = () => {
    const ladder = payload.ladder || {};
    const tiers = Array.isArray(ladder.tiers) ? ladder.tiers : [];
    if (!tiers.length) return <Empty text={loaded ? '暂无连板梯队数据' : '正在加载…'} />;
    return tiers.map((tier) => (
      <Card key={String(tier.lianban)} style={styles.card}>
        <Text style={[styles.name, { marginBottom: 6 }]}>{tier.lianban} 板 · {tier.count} 只</Text>
        {(tier.stocks || []).slice(0, 12).map((s) => (
          <View key={String(s.code || s.name)} style={[styles.row, { paddingVertical: 3 }]}>
            <Text style={styles.meta}>{s.name || s.code || '—'}</Text>
            <Text style={styles.meta}>{s.code || ''}{s.reason ? ` · ${s.reason}` : ''}</Text>
          </View>
        ))}
      </Card>
    ));
  };

  const renderSentiment = () => {
    const s = payload.sentiment || {};
    const report = s.report || s;
    const inputs = report.inputs || {};
    const seal = (report.parts || []).find((p) => p && p.key === 'sealRate');
    const rows = [
      ['涨停', inputs.limitUp],
      ['跌停', payload.counts?.limitDown],
      ['炸板', inputs.broken],
      ['连板高度', inputs.maxBoard],
      ['上涨', inputs.up],
      ['下跌', inputs.down],
      ['封板率', Number.isFinite(seal?.raw) ? `${(seal.raw * 100).toFixed(1)}%` : null],
      ['评分', report.score],
      ['温度', report.tier?.label || report.tier],
    ];
    return (
      <Card style={styles.card}>
        {rows.filter(([, v]) => v != null).map(([k, v]) => (
          <View key={String(k)} style={[styles.row, { paddingVertical: 4 }]}>
            <Text style={styles.meta}>{k}</Text>
            <Text style={styles.num}>{String(v)}</Text>
          </View>
        ))}
        {rows.every(([, v]) => v == null) && <Empty text="情绪数据暂不可用" />}
      </Card>
    );
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>热点池</Text>
        <Text style={styles.subtitle}>
          {payload.poolDate ? `${payload.poolDate} · 涨停 ${payload.counts?.limitUp ?? '—'} / 龙虎榜 ${payload.counts?.billboard ?? '—'}` : '涨停池 / 龙虎榜 / 热榜'}
        </Text>
        <View style={styles.chipRow}>
          {TABS.map((t) => (
            <Chip key={t.key} label={t.label} active={tab === t.key} styles={styles} onPress={() => setTab(t.key)} />
          ))}
        </View>
        {tab !== 'sentiment' && tab !== 'ladder' && (
          <View style={styles.searchRow}>
            <TextInput style={styles.searchInput} placeholder="筛选名称 / 代码" value={query} onChangeText={setQuery} />
            <TouchableOpacity style={styles.button} onPress={load}><Text style={styles.buttonText}>刷新</Text></TouchableOpacity>
          </View>
        )}
      </View>
      {tab === 'sentiment' || tab === 'ladder' ? (
        <FlatList
          style={styles.list}
          data={[0]}
          refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor="#2563eb" />}
          renderItem={tab === 'sentiment' ? renderSentiment : renderLadder}
        />
      ) : (
        <FlatList
          style={styles.list}
          data={items}
          keyExtractor={(it, i) => `${it.code || it.securityCode || i}`}
          refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor="#2563eb" />}
          renderItem={tab === 'billboard' ? renderBillboard : renderPool}
          ListEmptyComponent={loading ? <ActivityIndicator style={{ marginTop: 40 }} /> : <Empty text={loaded ? '暂无数据' : '正在加载…'} />}
        />
      )}
    </View>
  );
}
