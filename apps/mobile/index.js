/**
 * 选股王公开安卓版入口。
 * 只做两件事：装好平台存储后端 → 渲染 App。
 */
import { AppRegistry } from 'react-native';
import App from './src/App';
import { name as appName } from './app.json';

AppRegistry.registerComponent(appName, () => App);
