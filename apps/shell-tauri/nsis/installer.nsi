; Goffice Windows NSIS Installer (x64 / x86)
Unicode true

!include "MUI2.nsh"
!include "FileFunc.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "1.0.0"
!endif
!ifndef APP_ARCH
  !define APP_ARCH "x64"
!endif
!ifndef STAGE_DIR
  !error "STAGE_DIR must be defined"
!endif
!ifndef OUT_FILE
  !error "OUT_FILE must be defined"
!endif
!ifndef ICON_FILE
  !error "ICON_FILE must be defined"
!endif

!define APP_NAME "Goffice"
!define APP_PUBLISHER "Goffice"
!define APP_URL "https://github.com/uAcharGG/goffice"
!define APP_EXE "Goffice.exe"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${APP_NAME}"
!define CAP_KEY "Software\Goffice\Capabilities"

Name "${APP_NAME} ${APP_VERSION} (${APP_ARCH})"
OutFile "${OUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\${APP_NAME}"
InstallDirRegKey HKCU "${UNINST_KEY}" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails show
ShowUnInstDetails show

; Branding icons
!define MUI_ICON "${ICON_FILE}"
!define MUI_UNICON "${ICON_FILE}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "启动 ${APP_NAME}"

; Installer pages
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

; Uninstaller pages
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

; Languages (Simplified Chinese primary, English fallback)
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"

; Register ProgID, OpenWithProgids, and Windows Default Apps Capabilities
!macro GofficeRegFileAssoc EXT DESC ICON_NAME
  WriteRegStr HKCU "Software\Classes\Goffice.${EXT}" "" "${DESC}"
  WriteRegStr HKCU "Software\Classes\Goffice.${EXT}" "FriendlyTypeName" "${DESC}"
  WriteRegStr HKCU "Software\Classes\Goffice.${EXT}\DefaultIcon" "" "$INSTDIR\resources\icons\${ICON_NAME}.ico,0"
  WriteRegStr HKCU "Software\Classes\Goffice.${EXT}\shell\open\command" "" '"$INSTDIR\${APP_EXE}" "%1"'
  WriteRegNone HKCU "Software\Classes\.${EXT}\OpenWithProgids" "Goffice.${EXT}"
  WriteRegStr HKCU "${CAP_KEY}\FileAssociations" ".${EXT}" "Goffice.${EXT}"
!macroend

!macro GofficeUnregFileAssoc EXT
  DeleteRegValue HKCU "Software\Classes\.${EXT}\OpenWithProgids" "Goffice.${EXT}"
  DeleteRegKey HKCU "Software\Classes\Goffice.${EXT}"
!macroend

; Register scoped Windows Explorer native "New" (ShellNew) entry
!macro GofficeRegShellNew EXT
  WriteRegStr HKCU "Software\Classes\.${EXT}\Goffice.${EXT}\ShellNew" "FileName" "$INSTDIR\resources\shell-new\blank.${EXT}"
!macroend

!macro GofficeUnregShellNew EXT
  DeleteRegKey HKCU "Software\Classes\.${EXT}\Goffice.${EXT}\ShellNew"
  DeleteRegKey /ifempty HKCU "Software\Classes\.${EXT}\Goffice.${EXT}"
!macroend

; Register cascading desktop/folder background right-click "Goffice 新建" entry
!macro GofficeRegCtxNew KEY LABEL EXT ICON_NAME
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\GofficeNew\shell\${KEY}" "MUIVerb" "${LABEL}"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\GofficeNew\shell\${KEY}" "Icon" "$INSTDIR\resources\icons\${ICON_NAME}.ico,0"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\GofficeNew\shell\${KEY}\command" "" '"$INSTDIR\${APP_EXE}" --new-file ${EXT} "%V"'
!macroend

; Stop any running Goffice processes (including bundled node.exe) scoped to $INSTDIR and wait for file locks
!macro GofficeStopRunning
  InitPluginsDir
  File /oname=$PLUGINSDIR\stop-goffice.ps1 "stop-goffice.ps1"
  nsExec::ExecToStack 'cmd.exe /C taskkill /F /IM Goffice.exe /T >NUL 2>&1 & taskkill /F /IM xlsx-sidecar.exe /T >NUL 2>&1'
  Pop $0
  Pop $1
  nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "$PLUGINSDIR\stop-goffice.ps1" -InstallDir "$INSTDIR"'
  Pop $0
  Pop $1
  Sleep 200
!macroend

Section "Install" SecMain
  ; Close any running instances before overwriting files (essential for auto-update)
  !insertmacro GofficeStopRunning

  SetOutPath "$INSTDIR"
  File /r "${STAGE_DIR}\*.*"

  ; Create Start Menu & Desktop shortcuts
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0

  ; Windows Default Apps Capabilities registration (HKCU, no admin required)
  WriteRegStr HKCU "${CAP_KEY}" "ApplicationName" "${APP_NAME}"
  WriteRegStr HKCU "${CAP_KEY}" "ApplicationDescription" "Goffice AI Office Suite"
  WriteRegStr HKCU "Software\RegisteredApplications" "${APP_NAME}" "${CAP_KEY}"

  ; All 28 supported file associations
  !insertmacro GofficeRegFileAssoc "docx" "Word 文档" "docx"
  !insertmacro GofficeRegFileAssoc "doc" "Word 97-2003 文档" "docx"
  !insertmacro GofficeRegFileAssoc "dot" "Word 97-2003 模板" "docx"
  !insertmacro GofficeRegFileAssoc "odt" "OpenDocument 文本文档" "docx"
  !insertmacro GofficeRegFileAssoc "ott" "OpenDocument 文本模板" "docx"
  !insertmacro GofficeRegFileAssoc "hwpx" "Hancom HWPX 文档" "docx"
  !insertmacro GofficeRegFileAssoc "hwp" "Hancom HWP 文档" "docx"
  !insertmacro GofficeRegFileAssoc "xlsx" "Excel 工作簿" "xlsx"
  !insertmacro GofficeRegFileAssoc "xlsm" "Excel 启用宏的工作簿" "xlsx"
  !insertmacro GofficeRegFileAssoc "xls" "Excel 97-2003 工作簿" "xlsx"
  !insertmacro GofficeRegFileAssoc "csv" "CSV 表格文件" "xlsx"
  !insertmacro GofficeRegFileAssoc "tsv" "TSV 表格文件" "xlsx"
  !insertmacro GofficeRegFileAssoc "ods" "OpenDocument 电子表格" "xlsx"
  !insertmacro GofficeRegFileAssoc "ots" "OpenDocument 电子表格模板" "xlsx"
  !insertmacro GofficeRegFileAssoc "pptx" "PowerPoint 演示文稿" "pptx"
  !insertmacro GofficeRegFileAssoc "ppt" "PowerPoint 97-2003 演示文稿" "pptx"
  !insertmacro GofficeRegFileAssoc "odp" "OpenDocument 演示文稿" "pptx"
  !insertmacro GofficeRegFileAssoc "otp" "OpenDocument 演示文稿模板" "pptx"
  !insertmacro GofficeRegFileAssoc "pdf" "PDF 文档" "pdf"
  !insertmacro GofficeRegFileAssoc "md" "Markdown 文档" "md"
  !insertmacro GofficeRegFileAssoc "markdown" "Markdown 文档" "md"
  !insertmacro GofficeRegFileAssoc "txt" "文本文档" "txt"
  !insertmacro GofficeRegFileAssoc "json" "JSON 文档" "json"
  !insertmacro GofficeRegFileAssoc "html" "HTML 网页" "html"
  !insertmacro GofficeRegFileAssoc "htm" "HTML 网页" "html"
  !insertmacro GofficeRegFileAssoc "whiteboard" "Goffice 白板" "whiteboard"
  !insertmacro GofficeRegFileAssoc "vsdx" "Visio 绘图" "whiteboard"
  !insertmacro GofficeRegFileAssoc "vsdm" "Visio 启用宏的绘图" "whiteboard"

  ; Set default handler for Goffice's exclusive .whiteboard format
  WriteRegStr HKCU "Software\Classes\.whiteboard" "" "Goffice.whiteboard"

  ; Native Windows Explorer "New" (ShellNew) entries for the 7 native writable formats
  !insertmacro GofficeRegShellNew "docx"
  !insertmacro GofficeRegShellNew "xlsx"
  !insertmacro GofficeRegShellNew "pptx"
  !insertmacro GofficeRegShellNew "pdf"
  !insertmacro GofficeRegShellNew "md"
  !insertmacro GofficeRegShellNew "html"
  !insertmacro GofficeRegShellNew "whiteboard"

  ; Desktop / folder background right-click cascading menu: "Goffice 新建 ▶"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\GofficeNew" "MUIVerb" "Goffice 新建"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\GofficeNew" "Icon" "$INSTDIR\${APP_EXE},0"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\GofficeNew" "SubCommands" ""
  !insertmacro GofficeRegCtxNew "01_docx" "Word 文档 (.docx)" "docx" "docx"
  !insertmacro GofficeRegCtxNew "02_xlsx" "Excel 表格 (.xlsx)" "xlsx" "xlsx"
  !insertmacro GofficeRegCtxNew "03_pptx" "PPT 演示 (.pptx)" "pptx" "pptx"
  !insertmacro GofficeRegCtxNew "04_pdf" "PDF 文档 (.pdf)" "pdf" "pdf"
  !insertmacro GofficeRegCtxNew "05_md" "Markdown 文档 (.md)" "md" "md"
  !insertmacro GofficeRegCtxNew "06_html" "HTML 网页 (.html)" "html" "html"
  !insertmacro GofficeRegCtxNew "07_whiteboard" "白板 (.whiteboard)" "whiteboard" "whiteboard"

  ; Write uninstaller and Add/Remove Programs registry metadata
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKCU "${UNINST_KEY}" "URLInfoAbout" "${APP_URL}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE},0"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1

  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINST_KEY}" "EstimatedSize" "$0"

  ; Notify Explorer to refresh file associations, icons, and context menus
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'

  ; In silent auto-update mode (/S), relaunch Goffice automatically after upgrade
  IfSilent 0 +2
    Exec '"$INSTDIR\${APP_EXE}"'
SectionEnd

Section "Uninstall"
  !insertmacro GofficeStopRunning

  ; Remove context menu, ShellNew, and file association registrations cleanly
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\GofficeNew"

  !insertmacro GofficeUnregShellNew "docx"
  !insertmacro GofficeUnregShellNew "xlsx"
  !insertmacro GofficeUnregShellNew "pptx"
  !insertmacro GofficeUnregShellNew "pdf"
  !insertmacro GofficeUnregShellNew "md"
  !insertmacro GofficeUnregShellNew "html"
  !insertmacro GofficeUnregShellNew "whiteboard"

  !insertmacro GofficeUnregFileAssoc "docx"
  !insertmacro GofficeUnregFileAssoc "doc"
  !insertmacro GofficeUnregFileAssoc "dot"
  !insertmacro GofficeUnregFileAssoc "odt"
  !insertmacro GofficeUnregFileAssoc "ott"
  !insertmacro GofficeUnregFileAssoc "hwpx"
  !insertmacro GofficeUnregFileAssoc "hwp"
  !insertmacro GofficeUnregFileAssoc "xlsx"
  !insertmacro GofficeUnregFileAssoc "xlsm"
  !insertmacro GofficeUnregFileAssoc "xls"
  !insertmacro GofficeUnregFileAssoc "csv"
  !insertmacro GofficeUnregFileAssoc "tsv"
  !insertmacro GofficeUnregFileAssoc "ods"
  !insertmacro GofficeUnregFileAssoc "ots"
  !insertmacro GofficeUnregFileAssoc "pptx"
  !insertmacro GofficeUnregFileAssoc "ppt"
  !insertmacro GofficeUnregFileAssoc "odp"
  !insertmacro GofficeUnregFileAssoc "otp"
  !insertmacro GofficeUnregFileAssoc "pdf"
  !insertmacro GofficeUnregFileAssoc "md"
  !insertmacro GofficeUnregFileAssoc "markdown"
  !insertmacro GofficeUnregFileAssoc "txt"
  !insertmacro GofficeUnregFileAssoc "json"
  !insertmacro GofficeUnregFileAssoc "html"
  !insertmacro GofficeUnregFileAssoc "htm"
  !insertmacro GofficeUnregFileAssoc "whiteboard"
  !insertmacro GofficeUnregFileAssoc "vsdx"
  !insertmacro GofficeUnregFileAssoc "vsdm"

  ReadRegStr $0 HKCU "Software\Classes\.whiteboard" ""
  ${If} $0 == "Goffice.whiteboard"
    DeleteRegValue HKCU "Software\Classes\.whiteboard" ""
  ${EndIf}

  DeleteRegValue HKCU "Software\RegisteredApplications" "${APP_NAME}"
  DeleteRegKey HKCU "Software\Goffice"

  Delete "$DESKTOP\${APP_NAME}.lnk"
  RMDir /r "$SMPROGRAMS\${APP_NAME}"
  DeleteRegKey HKCU "${UNINST_KEY}"
  RMDir /r "$INSTDIR"

  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
SectionEnd
