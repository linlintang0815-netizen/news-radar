'use strict';

import React from 'react';
import { View, Text, ScrollView, TouchableOpacity, Linking } from 'react-native';
import { ACCENTS } from '../theme';
import { Card, Chip } from '../components';

export default function SettingsScreen({ styles, accentKey, onAccent }) {
  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title}>设置</Text>
        <Text style={styles.subtitle}>选股王公开版 · 端侧直连，不连自建服务器</Text>
      </View>
      <ScrollView style={styles.list}>
        <Card style={styles.card}>
          <Text style={[styles.section, { marginTop: 0 }]}>强调色</Text>
          <View style={styles.chipRow}>
            {Object.values(ACCENTS).map((a) => (
              <Chip
                key={a.key}
                label={a.label}
                active={accentKey === a.key}
                styles={styles}
                onPress={() => onAccent(a.key)}
              />
            ))}
          </View>
        </Card>
        <Card style={styles.card}>
          <Text style={[styles.section, { marginTop: 0 }]}>数据说明</Text>
          <Text style={styles.meta}>
            快讯：金十 / 同花顺 / 东财 / 新浪；行情：腾讯 / 新浪；板块：腾讯板块字典 + 同花顺；热点池：东财涨停池 / 龙虎榜 / 同花顺热榜。
          </Text>
          <Text style={[styles.meta, { marginTop: 6 }]}>
            数据直连公开接口，可能受上游限流影响；缺失一律显示「—」，不伪造 0。
          </Text>
        </Card>
        <Card style={styles.card}>
          <Text style={[styles.section, { marginTop: 0 }]}>关于</Text>
          <Text style={styles.meta}>版本 0.1.0 · 数据引擎 news-radar-engine</Text>
          <TouchableOpacity style={{ marginTop: 10 }} onPress={() => Linking.openURL('https://github.com/')}>
            <Text style={{ color: '#2563eb', fontSize: 14 }}>项目主页（待填 GitHub 地址）</Text>
          </TouchableOpacity>
        </Card>
      </ScrollView>
    </View>
  );
}
