'use strict';

import React from 'react';
import { View, Text, ScrollView, TouchableOpacity, Linking } from 'react-native';
import { ACCENTS } from '../theme';
import { Card, Chip } from '../components';
import { APP_VERSION, RELEASE_URL } from '../version';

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
          <Text style={styles.meta}>版本 {APP_VERSION} · 数据引擎 news-radar-engine</Text>
          <TouchableOpacity style={{ marginTop: 10 }} onPress={() => Linking.openURL(RELEASE_URL)}>
            <Text style={{ color: '#2563eb', fontSize: 14 }}>检查新版本 / 项目主页</Text>
          </TouchableOpacity>
        </Card>
      </ScrollView>
    </View>
  );
}
