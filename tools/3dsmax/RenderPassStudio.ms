/*
  Render Pass Studio — кнопка для 3ds Max + Corona. Версия 0.6.

  Одна кнопка "RPS", два клика:
    1-й клик: добавляет в сцену нужные рендер-элементы Corona (если их нет).
    Рендерите как обычно.
    2-й клик: сохраняет рендер со всеми элементами в один файл CXR
              <папка сцены>\RenderPassStudio\<имя сцены>_<дата-время>.cxr
              и открывает его в Render Pass Studio (если программа установлена)
              или показывает в Проводнике.

  Shift + клик по кнопке — отчёт диагностики (откроется в Блокноте).

  Установка: перетащите этот файл в окно 3ds Max — кнопка сразу сработает (1-й клик).
  Чтобы вынести кнопку на панель: Customize -> Customize User Interface -> Toolbars,
  категория "Render Pass Studio", перетащите "RPS" на панель инструментов.
*/

global RPS_VERSION = "0.6"
global RPS_LOG = ""

-- Нужные элементы. Имена не должны совпадать с именами функций: MAXScript не различает регистр.
global RPS_WANTED_ELEMENTS = #(
  "CMasking_Cryptomatte",
  "CShading_SourceColor",
  "CShading_RawComponent",
  "CESSENTIAL_Reflect",
  "CMasking_ID"
)

fn RPS_say msg =
(
  RPS_LOG += msg + "\n"
  format "[RPS] %\n" msg
)

fn RPS_findClass name =
(
  local found = undefined
  for c in RenderElement.classes while found == undefined do
    if (c as string) == name then found = c
  found
)

fn RPS_sceneElements =
(
  local rem = maxOps.GetCurRenderElementMgr()
  local out = #()
  for i = 0 to rem.NumRenderElements() - 1 do append out (rem.GetRenderElement i)
  out
)

fn RPS_hasElement name =
(
  local res = false
  for el in RPS_sceneElements() while not res do
    if ((classOf el) as string) == name then res = true
  res
)

fn RPS_missingElements =
(
  for n in RPS_WANTED_ELEMENTS where not (RPS_hasElement n) collect n
)

fn RPS_isCorona =
(
  matchPattern ((classOf renderers.current) as string) pattern:"*Corona*"
)

fn RPS_addMissing =
(
  local rem = maxOps.GetCurRenderElementMgr()
  local wasOpen = false
  try (wasOpen = renderSceneDialog.isOpen(); if wasOpen then renderSceneDialog.close()) catch ()
  local added = #()
  for name in RPS_missingElements() do
  (
    local cls = RPS_findClass name
    if cls == undefined then RPS_say ("Нет такого элемента в этой версии Corona: " + name)
    else
    (
      local el = undefined
      try (el = cls elementName:name) catch (try (el = cls()) catch ())
      if el != undefined and (rem.AddRenderElement el) then append added name
      else RPS_say ("Не удалось добавить: " + name)
    )
  )
  try (if wasOpen then renderSceneDialog.open()) catch ()
  for n in added do RPS_say ("Добавлен: " + n)
  added
)

-- Элемент AO (Dirt): CTexmap с картой CoronaAO, имя RPS_AO. Если не получится — просто пропускаем.
fn RPS_aoClasses =
(
  local el = RPS_findClass "CTexmap"
  local ao = undefined
  for c in textureMap.classes while ao == undefined do
    if (c as string) == "CoronaAO" then ao = c
  if el != undefined and ao != undefined then #(el, ao) else undefined
)

fn RPS_hasAO =
(
  local res = false
  for el in RPS_sceneElements() while not res do
    try (if (el.elementName as string) == "RPS_AO" then res = true) catch ()
  res
)

fn RPS_needAO = (not (RPS_hasAO())) and (RPS_aoClasses() != undefined)

fn RPS_addAO =
(
  local cls = RPS_aoClasses()
  if cls == undefined then return false
  local el = undefined
  try (el = cls[1] elementName:"RPS_AO") catch (try (el = cls[1]()) catch ())
  if el == undefined then (RPS_say "Не удалось создать элемент AO"; return false)
  try (el.elementName = "RPS_AO") catch ()
  local m = cls[2]()
  local ok = false
  try (el.texmap = m; ok = true) catch ()
  if not ok then try (setProperty el #texmap m; ok = true) catch ()
  if not ok then (RPS_say "Элемент AO: не удалось назначить карту CoronaAO"; return false)
  local rem = maxOps.GetCurRenderElementMgr()
  local wasOpen = false
  try (wasOpen = renderSceneDialog.isOpen(); if wasOpen then renderSceneDialog.close()) catch ()
  local res = rem.AddRenderElement el
  try (if wasOpen then renderSceneDialog.open()) catch ()
  if res then RPS_say "Добавлен: RPS_AO (AO / Dirt)"
  res
)

fn RPS_pad2 v = (if v < 10 then "0" + (v as string) else (v as string))

fn RPS_timestamp =
(
  local t = getLocalTime()  -- #(год, месяц, день недели, день, часы, минуты, секунды, мс)
  (t[1] as string) + (RPS_pad2 t[2]) + (RPS_pad2 t[4]) + "_" + (RPS_pad2 t[5]) + (RPS_pad2 t[6]) + (RPS_pad2 t[7])
)

fn RPS_outputFolder =
(
  local root = if maxFilePath != "" then maxFilePath + "RenderPassStudio\\" else (getDir #renderoutput) + "\\RenderPassStudio\\"
  local base = if maxFileName != "" then getFilenameFile maxFileName else "render"
  root + base + "_" + (RPS_timestamp()) + "\\"
)

-- Ищет установленную программу Render Pass Studio.
fn RPS_findApp =
(
  local candidates = #(
    (systemTools.getEnvVariable "LOCALAPPDATA") + "\\Programs\\render-pass-studio\\Render Pass Studio.exe",
    (systemTools.getEnvVariable "LOCALAPPDATA") + "\\Programs\\Render Pass Studio\\Render Pass Studio.exe",
    (systemTools.getEnvVariable "ProgramFiles") + "\\Render Pass Studio\\Render Pass Studio.exe"
  )
  local found = undefined
  for c in candidates while found == undefined do
    if c != undefined and doesFileExist c then found = c
  found
)

fn RPS_saveRender =
(
  local folder = if maxFilePath != "" then maxFilePath + "RenderPassStudio\\" else (getDir #renderoutput) + "\\RenderPassStudio\\"
  makeDir folder all:true
  local base = if maxFileName != "" then getFilenameFile maxFileName else "render"
  local target = folder + base + "_" + (RPS_timestamp()) + ".cxr"
  -- Основной способ: один файл CXR со всеми элементами, денойзом и LightMix.
  try (CoronaRenderer.CoronaFp.dumpVfb target) catch (RPS_say ("Ошибка dumpVfb: " + (getCurrentException())))
  local opened = target
  if not (doesFileExist target) then
  (
    -- Запасной способ: все элементы отдельными EXR в папку (программа соберёт их сама).
    RPS_say "CXR не сохранился, пробую saveAllElements"
    local sub = folder + base + "_" + (RPS_timestamp()) + "\\"
    makeDir sub all:true
    try (fopenexr.SetCompression 3) catch ()
    try (CoronaRenderer.CoronaFp.saveAllElements (sub + base + ".exr")) catch (RPS_say ("Ошибка saveAllElements: " + (getCurrentException())))
    if (getFiles (sub + "*.exr")).count == 0 then
    (
      messageBox "Не удалось сохранить: сначала отрендерите сцену (в окне рендера Corona должен быть готовый рендер)." title:"Render Pass Studio"
      return undefined
    )
    opened = trimRight sub "\\"
  )
  RPS_say ("Сохранено: " + opened)
  local app = RPS_findApp()
  if app != undefined then ShellLaunch app ("\"" + opened + "\"")
  else ShellLaunch "explorer.exe" ("/select,\"" + opened + "\"")
  opened
)

fn RPS_report =
(
  local ss = stringStream ""
  format "Render Pass Studio %\n3ds Max: %\n" RPS_VERSION ((maxVersion())[1]) to:ss
  try (format "Рендер: %\nCorona: %\n\n" (classOf renderers.current) (CoronaRenderer.CoronaFp.getVersionString()) to:ss) catch ()
  format "--- Рендер-элементы сцены ---\n" to:ss
  for el in RPS_sceneElements() do
  (
    local nm = "?"
    try (nm = el.elementName) catch ()
    format "% [%]\n" nm (classOf el) to:ss
    local props = #()
    try (props = getPropNames el) catch ()
    for p in props do
    (
      local v = "?"
      try (v = (getProperty el p) as string) catch ()
      format "    % = %\n" p v to:ss
    )
  )
  format "\n--- OpenEXR ---\n" to:ss
  try (showInterfaces fopenexr to:ss) catch (format "%\n" (getCurrentException()) to:ss)
  format "\n--- Журнал ---\n%\n" RPS_LOG to:ss
  local path = (getDir #temp) + "\\RenderPassStudio_report.txt"
  local f = undefined
  try (f = openFile path mode:"wt" encoding:#utf8) catch ()
  if f == undefined then try (f = createFile path) catch ()
  if f != undefined then
  (
    format "%" (ss as string) to:f
    close f
    ShellLaunch "notepad.exe" ("\"" + path + "\"")
  )
  else messageBox (ss as string) title:"Render Pass Studio"
)

-- Главное действие кнопки.
fn RPS_run =
(
  RPS_LOG = ""
  if keyboard.shiftPressed then return RPS_report()
  if not (RPS_isCorona()) then
  (
    messageBox "Текущий рендер не Corona. Выберите Corona в Render Setup." title:"Render Pass Studio"
    return false
  )
  local missing = RPS_missingElements()
  local needAO = RPS_needAO()
  if missing.count > 0 or needAO then
  (
    local added = RPS_addMissing()
    if needAO and (RPS_addAO()) then append added "RPS_AO (AO / Dirt)"
    local msg = "Добавлены рендер-элементы:\n"
    for n in added do msg += "  • " + n + "\n"
    msg += "\nТеперь отрендерите сцену и нажмите RPS ещё раз — рендер сохранится и откроется в Render Pass Studio."
    messageBox msg title:"Render Pass Studio"
  )
  else
  (
    local folder = RPS_saveRender()
    if folder != undefined then format "[RPS] Сохранено: %\n" folder
  )
  true
)

macroScript RPS
  category:"Render Pass Studio"
  buttonText:"RPS"
  tooltip:"Render Pass Studio: 1-й клик — добавить элементы, после рендера — сохранить и открыть. Shift+клик — диагностика"
(
  on execute do
  (
    if RPS_run != undefined then RPS_run()
    else messageBox "Запустите файл RenderPassStudio.ms ещё раз (Scripting -> Run Script)." title:"Render Pass Studio"
  )
)

RPS_run()
