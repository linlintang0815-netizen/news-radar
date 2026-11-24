# 选股王公开安卓版

面向公众分发的安卓端，和私有云+手机端规划（`news-radar-app`）是**两个项目**：这里不连自建服务器，全部数据端侧直连公开源，复用 `packages/engine` 的同一套引擎。

## 状态

- ✅ RN 工程骨架（原生 `android/` 已就位，RN 0.88.1）
- ✅ 引擎接线：`src/storage.js` 把 AsyncStorage 适配成引擎需要的同步 fs 后端，代码表随包预加载
- ✅ 五个 tab：快讯 / 板块 / 热点池 / 行情自选 / 设置
- ✅ 浅色主题 + 蓝/绿/橙/紫四套强调色（与桌面版一致）
- ⏳ APK 未构建：本机无 Android SDK、Java 仅 11；RN 0.88 需 JDK 17 + Android SDK 35

## 构建 APK（在有 SDK 的机器上）

```bash
# 前置：JDK 17、Android SDK Platform 35 + Build Tools、ANDROID_HOME 指向 SDK
npm install
npx react-native run-android          # 连设备/模拟器直接跑
# 或打正式包：
cd android && ./gradlew assembleRelease
```

产物：`android/app/build/outputs/apk/release/app-release.apk`

## 数据链路

```
RN 原生 fetch（无 CORS）
  → news-radar-engine（packages/engine，纯 JS）
  → storage.setBackend（AsyncStorage 内存镜像）
  → 五个 tab 的 FlatList
```

- 缺失值一律 `null` → 界面显示「—」，绝不写 0 兜底
- 全部直连公开源，上游失败显示中文错误，不编造数据
- 自选股、强调色存本机 AsyncStorage，不上传

## 合规提醒

公开分发直连腾讯/新浪/东财等公共接口，用户量上来可能触发限流；商业用途请先确认各源使用条款。上架 Google Play / 国内应用商店需要相应资质。
