export type Lang = 'ru' | 'en';

const dict = {
  appName: ['Render Pass Studio', 'Render Pass Studio'],
  open: ['Открыть рендер', 'Open render'],
  addPass: ['Добавить пасс из файла', 'Add pass from file'],
  saveProject: ['Сохранить проект', 'Save project'],
  openProject: ['Открыть проект', 'Open project'],
  export: ['Экспорт', 'Export'],
  backups: ['Резервные копии', 'Backups'],
  refresh: ['Обновить', 'Refresh'],
  refreshTip: ['Открыть свежий рендер из той же папки, сохранив все слои правок (F5)', 'Open the newest render from the same folder, keeping all edit layers (F5)'],
  refreshDesktopOnly: ['Доступно в программе для Windows', 'Available in the Windows app'],
  refreshed: ['Рендер обновлён: {f}. Правки сохранены.', 'Render refreshed: {f}. Edits kept.'],
  listToggle: ['Список', 'List'],
  listToggleTip: ['Показать или скрыть список объектов (L)', 'Show or hide the object list (L)'],
  pinsToggle: ['Метки', 'Markers'],
  pinsToggleTip: ['Показать или скрыть метки объектов на рендере', 'Show or hide object markers on the render'],
  pinAdd: ['Поставить метку на рендере (P)', 'Put a marker on the render (P)'],
  pinRemove: ['Убрать метку', 'Remove marker'],
  pinHint: ['P — метка', 'P: marker'],
  undo: ['Отменить', 'Undo'],
  redo: ['Повторить', 'Redo'],
  beforeAfter: ['До / После', 'Before / After'],
  simple: ['Простой', 'Simple'],
  advanced: ['Расширенный', 'Advanced'],
  mode: ['Режим', 'Mode'],
  language: ['Язык', 'Language'],
  dropHint: ['Перетащите сюда рендер Corona: CXR, многослойный EXR, файлы после Save All или целую папку. Или нажмите «Открыть рендер».', 'Drop a Corona render here: CXR, multilayer EXR, Save All files or a whole folder. Or click “Open render”.'],
  loading: ['Загрузка', 'Loading'],
  passes: ['Пассы', 'Passes'],
  objects: ['Объекты', 'Objects'],
  layers: ['Слои правок', 'Adjustment layers'],
  addLayer: ['Новый слой', 'New layer'],
  deleteLayer: ['Удалить', 'Delete'],
  duplicateLayer: ['Дублировать', 'Duplicate'],
  noLayers: ['Кликните по объекту на картинке, чтобы создать слой', 'Click an object in the image to create a layer'],
  selectBy: ['Выделять по', 'Select by'],
  selection: ['Выделение', 'Selection'],
  clearSelection: ['Очистить', 'Clear'],
  invert: ['Инвертировать', 'Invert'],
  feather: ['Растушёвка, px', 'Feather, px'],
  tolerance: ['Допуск цвета', 'Color tolerance'],
  showMask: ['Показать маску', 'Show mask'],
  physical: ['Физический режим (по пассам)', 'Physical mode (pass-based)'],
  physicalHint: ['Нужны пассы SourceColor и RawComponent (Diffuse)', 'Requires SourceColor and RawComponent (Diffuse) passes'],
  hue: ['Тон', 'Hue'],
  saturation: ['Насыщенность', 'Saturation'],
  lightness: ['Яркость', 'Lightness'],
  brightness: ['Светлота', 'Brightness'],
  contrast: ['Контраст', 'Contrast'],
  colorize: ['Тонирование', 'Colorize'],
  replaceColor: ['Заменить цвет', 'Replace color'],
  keepTexture: ['Сохранить фактуру', 'Keep texture'],
  reflections: ['Отражения', 'Reflections'],
  opacity: ['Непрозрачность', 'Opacity'],
  color: ['Цвет', 'Color'],
  palette: ['Палитра', 'Palette'],
  global: ['Вся картинка', 'Whole image'],
  exposure: ['Экспозиция', 'Exposure'],
  highlights: ['Сжатие светов', 'Highlight compression'],
  view: ['Показать', 'View'],
  viewResult: ['Результат', 'Result'],
  role_beauty: ['Beauty', 'Beauty'],
  role_albedo: ['Цвет материала (SourceColor)', 'Material color (SourceColor)'],
  role_lighting: ['Освещение (RawComponent)', 'Lighting (RawComponent)'],
  role_reflect: ['Отражения (Reflect)', 'Reflections (Reflect)'],
  role_mtlid: ['Masking ID', 'Masking ID'],
  role_wire: ['WireColor', 'WireColor'],
  none: ['— нет —', '— none —'],
  layer: ['Слой', 'Layer'],
  rename: ['Переименовать', 'Rename'],
  visible: ['Видимость', 'Visibility'],
  reset: ['Сбросить', 'Reset'],
  exportPng: ['PNG (8 бит)', 'PNG (8-bit)'],
  exportJpg: ['JPEG', 'JPEG'],
  exportDone: ['Сохранено', 'Saved'],
  saved: ['Проект сохранён', 'Project saved'],
  autosaved: ['Автосохранение', 'Autosaved'],
  restore: ['Восстановить', 'Restore'],
  noBackups: ['Резервных копий пока нет', 'No backups yet'],
  backupsHint: ['Программа автоматически сохраняет копию проекта при изменениях (не чаще раза в 30 секунд) и хранит последние 50.', 'The app automatically saves a copy of the project when it changes (at most every 30 seconds) and keeps the last 50.'],
  close: ['Закрыть', 'Close'],
  needExr: ['Сначала откройте рендер', 'Open a render first'],
  projectNeedsExr: ['Откройте рендер, для которого был сделан проект', 'Open the render this project was made for'],
  sizeMismatch: ['Размер рендера не совпадает с проектом', 'Render size does not match the project'],
  errNOT_EXR: ['Файл не является рендером CXR/EXR', 'The file is not a CXR/EXR render'],
  errDEEP_UNSUPPORTED: ['Deep EXR не поддерживается', 'Deep EXR is not supported'],
  errGeneric: ['Не удалось открыть файл', 'Could not open the file'],
  warnLossy: ['Файл сохранён со сжатием с потерями ({c}). Cryptomatte и геометрические пассы в таком файле испорчены: сохраняйте EXR со сжатием ZIP или PIZ.', 'The file uses lossy compression ({c}). Cryptomatte and geometry passes are corrupted by it: save EXR with ZIP or PIZ compression.'],
  noCrypto: ['В файле нет Cryptomatte. Выделение по Masking ID/WireColor работает, но с рваными краями.', 'No Cryptomatte in the file. Masking ID/WireColor selection works, but with jagged edges.'],
  hintClick: ['Клик — новый слой для объекта, Shift+клик — добавить в текущий слой, Alt+клик — убрать. Колесо — масштаб, правая/средняя кнопка — сдвиг, F — вписать, B — до/после, M — маска, P — метка на объекте, L — список.', 'Click: new layer for the object, Shift+click: add to the current layer, Alt+click: remove. Wheel zooms, right/middle drag pans, F fits, B before/after, M mask, P marks the object, L toggles the list.'],
  search: ['Поиск…', 'Search…'],
  newLayerName: ['Слой', 'Layer'],
  unsaved: ['Есть несохранённые изменения. Продолжить?', 'There are unsaved changes. Continue?'],
  passFile: ['Как использовать этот файл?', 'How should this file be used?'],
  webglError: ['Видеокарта не поддерживает WebGL2 с float-текстурами', 'The GPU does not support WebGL2 with float textures'],
  about: ['Версия', 'Version'],
  openPassFileRole: ['Роль пасса', 'Pass role'],
  apply: ['Применить', 'Apply'],
  cancel: ['Отмена', 'Cancel'],
  passSizeMismatch: ['Размер файла не совпадает с рендером', 'File size does not match the render'],
  idColor: ['ID-цвет', 'ID color'],
  cryptoView: ['Cryptomatte', 'Cryptomatte'],
  restored: ['Восстановлено из резервной копии', 'Restored from backup'],
  openBackupsFolder: ['Открыть папку', 'Open folder'],
  errProject: ['Это не файл проекта Render Pass Studio', 'This is not a Render Pass Studio project file'],
  memoryHint: ['Файл {size} — загрузка может занять время', 'File is {size}, loading may take a while'],
  shortcuts: ['Горячие клавиши', 'Shortcuts'],
  layerProps: ['Настройки слоя', 'Layer settings'],
  pickColor: ['Выбрать цвет', 'Pick color'],
  assembled: ['Собрано файлов в один рендер: {n}', 'Files combined into one render: {n}'],
} satisfies Record<string, [string, string]>;

export type Key = keyof typeof dict;

let lang: Lang = (localStorage.getItem('rps.lang') as Lang) || 'ru';

export function getLang(): Lang {
  return lang;
}

export function setLang(l: Lang) {
  lang = l;
  localStorage.setItem('rps.lang', l);
}

export function t(key: Key, vars?: Record<string, string>): string {
  let s = dict[key][lang === 'ru' ? 0 : 1];
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.replace(`{${k}}`, v);
  return s;
}

export function hasKey(key: string): key is Key {
  return key in dict;
}
