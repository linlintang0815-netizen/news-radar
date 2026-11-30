'use strict';

/**
 * 应用版本常量。
 *
 * 注意：升级版本时这里要和 android/app/build.gradle 的 versionName/versionCode
 * 一起改，否则「设置」页显示的版本会和实际安装的 APK 不一致。
 * 历史坑：v1.1 已发布，但设置页曾长期写死「版本 0.1.0」，
 * 导致用户无法从界面判断自己装的是修复前还是修复后的包。
 */
export const APP_VERSION = '1.4';
export const RELEASE_URL = 'https://github.com/Szzdzyzjj235554/news-radar/releases/tag/v1.4-android';
