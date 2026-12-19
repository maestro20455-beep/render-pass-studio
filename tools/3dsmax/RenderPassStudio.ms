/*
  Render Pass Studio — помощник для 3ds Max + Corona.
  Версия 0.3 (первая, требует проверки на вашей версии 3ds Max и Corona).

  Что делает:
    1. Добавляет в сцену нужные рендер-элементы Corona (если их ещё нет).
    2. Настраивает сохранение рендера в один многослойный EXR:
       сжатие ZIP, все рендер-элементы в файле, Cryptomatte и геометрия в 32 бита.
    После рендера 3ds Max сам записывает этот EXR — его можно сразу открыть в Render Pass Studio.

  Установка: перетащите этот файл в окно 3ds Max (или Scripting -> Run Script).
  Откроется окно помощника, а в Customize User Interface появится команда
  "Render Pass Studio" (категория "Render Pass Studio"), которую можно вынести на панель кнопкой.
*/

macroScript RenderPassStudio
  category:"Render Pass Studio"
  buttonText:"RPS"
  tooltip:"Render Pass Studio: подготовка рендера"
(
  on execute do
  (
    if RPS_openDialog != undefined then RPS_openDialog()
    else messageBox "Запустите файл RenderPassStudio.ms ещё раз (Scripting -> Run Script)." title:"Render Pass Studio"
  )
)

global RPS_VERSION = "0.3"
global RPS_log = ""
global RPS_openDialog
global RPS_dialog

-- Нужные элементы: #(класс Corona, обязательный?, 32 бита?)
global RPS_ELEMENTS = #(
  #("CMasking_Cryptomatte",   true,  true),
  #("CShading_SourceColor",   true,  false),
  #("CShading_RawComponent",  true,  false),
  #("CESSENTIAL_Reflect",     true,  false),
  #("CMasking_ID",            true,  false),
  #("CGeometry_WorldPosition", false, true),
  #("CGeometry_UvwCoords",    false, true),
  #("CGeometry_NormalsShading", false, true),
  #("CGeometry_ZDepth",       false, true)
)

fn RPS_say msg =
(
  RPS_log += msg + "\n"
  format "[RPS] %\n" msg
)

fn RPS_findClass name =
(
  local found = undefined
  for c in RenderElement.classes while found == undefined do
    if (c as string) == name then found = c
  found
)

fn RPS_elements =
(
  local rem = maxOps.GetCurRenderElementMgr()
  local out = #()
  for i = 0 to rem.NumRenderElements() - 1 do append out (rem.GetRenderElement i)
  out
)

fn RPS_hasElementOfClass name =
(
  local res = false
  for el in RPS_elements() while not res do
    if ((classOf el) as string) == name then res = true
  res
)

fn RPS_isCorona =
(
  matchPattern ((classOf renderers.current) as string) pattern:"*Corona*"
)

-- Добавляет недостающие элементы. withGeometry: добавлять ли геометрию для будущих функций (пол, грязь).
fn RPS_addElements withGeometry =
(
  local rem = maxOps.GetCurRenderElementMgr()
  local added = 0
  for e in RPS_ELEMENTS do
  (
    local name = e[1]
    if (e[2] or withGeometry) then
    (
      if RPS_hasElementOfClass name then RPS_say ("Уже есть: " + name)
      else
      (
        local cls = RPS_findClass name
        if cls == undefined then RPS_say ("НЕ НАЙДЕН класс элемента: " + name + " (другая версия Corona?)")
        else
        (
          local el = undefined
          try (el = cls elementName:name) catch (el = undefined)
          if el == undefined then try (el = cls()) catch ()
          if el != undefined and (rem.AddRenderElement el) then
          (
            added += 1
            RPS_say ("Добавлен: " + name)
          )
          else RPS_say ("Не удалось добавить: " + name)
        )
      )
    )
  )
  added
)

-- Список функций интерфейса OpenEXR (у разных версий 3ds Max они отличаются).
fn RPS_exrInterfaceText =
(
  local ss = stringStream ""
  try (showInterface fopenexr to:ss) catch (format "fopenexr недоступен: %\n" (getCurrentException()) to:ss)
  ss as string
)

fn RPS_exrHas fnName =
(
  matchPattern (RPS_exrInterfaceText()) pattern:("*" + fnName + "*") ignoreCase:true
)

fn RPS_try label code =
(
  local ok = true
  try (execute code) catch (ok = false; RPS_say ("Не вышло: " + label + " — " + (getCurrentException())))
  if ok then RPS_say ("OK: " + label)
  ok
)

fn RPS_is32 el =
(
  local cname = (classOf el) as string
  local res = false
  for e in RPS_ELEMENTS where e[1] == cname do res = e[3]
  res or matchPattern cname pattern:"*Cryptomatte*" or matchPattern cname pattern:"CGeometry_*"
)

-- Настраивает вывод рендера в один многослойный EXR.
fn RPS_setupOutput path =
(
  if not (matchPattern path pattern:"*.exr") then path += ".exr"
  makeDir (getFilenamePath path) all:true
  rendOutputFilename = path
  rendSaveFile = true
  RPS_say ("Файл рендера: " + path)

  RPS_try "сжатие ZIP" "fopenexr.SetCompression 3"
  RPS_try "сохранение строками (scanline)" "fopenexr.SetSaveScanline true"
  RPS_try "полное изображение" "fopenexr.SetSaveRegion false"
  RPS_try "основной слой RGBA 16 бит" "fopenexr.SetDefaultBitDepth 1"

  -- Рендер-элементы: добавляем слои сами, чтобы Cryptomatte и геометрия были в 32 битах.
  local manual = RPS_exrHas "AddRenderElementLayer"
  if manual then
  (
    RPS_try "ручной список элементов" "fopenexr.SetAutoAddRenderElements false"
    try (for i = (fopenexr.NumLayers()) - 1 to 0 by -1 do fopenexr.DelLayer i) catch (RPS_say "Не удалось очистить старый список слоёв")
    for el in RPS_elements() do
    (
      local fmt = if (RPS_is32 el) then 0 else 1   -- 0 = Full Float 32, 1 = Half Float 16
      local ok = true
      try (fopenexr.AddRenderElementLayer el el.elementName 0 fmt) catch (ok = false; RPS_say ("Слой не добавлен: " + el.elementName + " — " + (getCurrentException())))
      if ok then RPS_say ("Слой EXR: " + el.elementName + (if fmt == 0 then " (32 бита)" else " (16 бит)"))
    )
  )
  else
  (
    -- Запасной путь: всё автоматически и в 32 битах (файл тяжелее, но Cryptomatte не испортится).
    RPS_say "Ручной список слоёв недоступен, включаю автодобавление всех элементов в 32 битах"
    RPS_try "автодобавление элементов" "fopenexr.SetAutoAddRenderElements true"
    RPS_try "основной слой 32 бита" "fopenexr.SetDefaultBitDepth 0"
  )
)

fn RPS_defaultPath =
(
  local dir = if maxFilePath != "" then maxFilePath + "RenderPassStudio\\" else (getDir #renderoutput) + "\\RenderPassStudio\\"
  local base = if maxFileName != "" then getFilenameFile maxFileName else "render"
  dir + base + ".exr"
)

fn RPS_diagnostics =
(
  local ss = stringStream ""
  try (format "Render Pass Studio %\n" RPS_VERSION to:ss) catch ()
  try (format "3ds Max: %\n" ((maxVersion())[1]) to:ss) catch (format "3ds Max: ? (%)\n" (getCurrentException()) to:ss)
  try (format "Рендер: %\n\n" (classOf renderers.current) to:ss) catch (format "Рендер: ? (%)\n" (getCurrentException()) to:ss)
  format "--- Рендер-элементы сцены ---\n" to:ss
  try
  (
    local els = RPS_elements()
    format "Всего: %\n" els.count to:ss
    for el in els do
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
  )
  catch (format "ОШИБКА при чтении элементов: %\n" (getCurrentException()) to:ss)
  format "\n--- Классы элементов Corona ---\n" to:ss
  try (for c in RenderElement.classes where matchPattern (c as string) pattern:"C*_*" do format "%\n" c to:ss)
  catch (format "ОШИБКА: %\n" (getCurrentException()) to:ss)
  format "\n--- Вывод рендера ---\n" to:ss
  try (format "rendSaveFile = %\nrendOutputFilename = %\n" rendSaveFile rendOutputFilename to:ss) catch ()
  format "\n--- Интерфейсы Corona ---\n" to:ss
  try (showInterface CoronaRenderer.CoronaFp to:ss) catch (format "CoronaRenderer.CoronaFp: %\n" (getCurrentException()) to:ss)
  try (for i in (getInterfaces renderers.current) do (format "\n== %\n" i to:ss; showInterface i to:ss)) catch (format "getInterfaces: %\n" (getCurrentException()) to:ss)
  format "\n--- Интерфейс OpenEXR ---\n" to:ss
  try (format "%\n" (RPS_exrInterfaceText()) to:ss) catch (format "ОШИБКА: %\n" (getCurrentException()) to:ss)
  format "\n--- Журнал ---\n%\n" RPS_log to:ss
  ss as string
)

-- Сохраняет отчёт в текстовый файл и открывает его в Блокноте.
fn RPS_saveReport txt =
(
  local dir = (getDir #temp) + "\\"
  local path = dir + "RenderPassStudio_report.txt"
  local f = undefined
  try
  (
    f = openFile path mode:"wt" encoding:#utf8
    if f == undefined then f = createFile path encoding:#utf8
  )
  catch (try (f = createFile path) catch ())
  if f != undefined then
  (
    format "%" txt to:f
    close f
    try (ShellLaunch "notepad.exe" ("\"" + path + "\"")) catch ()
  )
  try (setClipboardText txt) catch ()
  path
)

fn RPS_openDialog =
(
  try (destroyDialog RPS_dialog) catch ()
  rollout RPS_dialog ("Render Pass Studio " + RPS_VERSION) width:420
  (
    label lblInfo "Подготовка сцены для Render Pass Studio" align:#left
    checkbox chkGeo "Добавить геометрию (для будущих функций: пол, грязь)" checked:false
    group "Куда сохранять EXR"
    (
      edittext edtPath "" width:330 across:2 align:#left
      button btnBrowse "..." width:40 align:#right
    )
    button btnPrepare "Подготовить сцену" width:400 height:40
    button btnRender "Подготовить и рендерить" width:400 height:30
    button btnDiag "Диагностика (скопировать отчёт)" width:400
    edittext edtLog "" height:170 readOnly:true

    fn refreshLog = (edtLog.text = RPS_log)

    fn prepare =
    (
      RPS_log = ""
      if not RPS_isCorona() then
      (
        messageBox "Текущий рендер не Corona. Выберите Corona в Render Setup и запустите снова." title:"Render Pass Studio"
        return false
      )
      local wasOpen = false
      try (wasOpen = renderSceneDialog.isOpen(); if wasOpen then renderSceneDialog.close()) catch ()
      try (RPS_addElements chkGeo.checked) catch (RPS_say ("ОШИБКА при добавлении элементов: " + (getCurrentException())))
      try (RPS_setupOutput edtPath.text) catch (RPS_say ("ОШИБКА при настройке EXR: " + (getCurrentException())))
      try (if wasOpen then renderSceneDialog.open()) catch ()
      RPS_say "Готово. После рендера EXR сохранится автоматически."
      refreshLog()
      true
    )

    on RPS_dialog open do (edtPath.text = RPS_defaultPath())
    on btnBrowse pressed do
    (
      local f = getSaveFileName caption:"Куда сохранять EXR" filename:edtPath.text types:"OpenEXR (*.exr)|*.exr"
      if f != undefined then edtPath.text = f
    )
    on btnPrepare pressed do prepare()
    on btnRender pressed do
    (
      if prepare() then
      (
        local ok = true
        try (max quick render) catch (ok = false)
        if not ok then try (render()) catch (RPS_say ("ОШИБКА запуска рендера: " + (getCurrentException())); refreshLog())
      )
    )
    on btnDiag pressed do
    (
      local txt = ""
      try (txt = RPS_diagnostics()) catch (txt = "ОШИБКА диагностики: " + (getCurrentException()))
      edtLog.text = txt
      local path = RPS_saveReport txt
      messageBox ("Отчёт сохранён и открыт в Блокноте:\n" + path + "\n\nПрикрепите этот файл в чат или скопируйте текст из Блокнота.") title:"Render Pass Studio"
    )
  )
  createDialog RPS_dialog
)

RPS_openDialog()
