import './styles.css';
import { App } from './app';
import { getLang } from './i18n';

document.documentElement.lang = getLang();
new App(document.getElementById('app')!);
