; Custom NSIS steps for the Windows installer (electron-builder "nsis.include").
; Settings -> open at login writes a value named after the app's AppUserModelId to the user's Run key (Electron's
; app.setLoginItemSettings). Removing the app removes it too; an update (which runs the old uninstaller first) keeps it.
; A removed entry that still opened the app is noted in the app's folder (which an uninstall keeps): the first start
; after installing again puts it back if it was on when Harness Team last looked (desktop/electron/login-item.cjs).
; One turned off in Windows (Startup apps) is not noted.

; ---- htFirstByteHKCU ----
; The first byte of a binary value under HKEY_CURRENT_USER into $R0 ("" when there is none). Windows keeps a Startup apps
; choice as such a value under Explorer\StartupApproved\Run: its first byte even = on, odd = turned off.
!macro htFirstByteHKCU SUBKEY VALUE
  Push $R1
  Push $R2
  Push $R3
  StrCpy $R0 ""
  System::Alloc 64
  Pop $R1
  StrCpy $R2 64
  System::Call 'advapi32::RegGetValueW(p 0x80000001, w "${SUBKEY}", w "${VALUE}", i 0x0000ffff, p 0, p R1, *i R2 R2) i .R3'
  ${if} $R3 == 0
  ${andIf} $R2 > 0
    System::Call '*$R1(&i1 .R0)'
  ${endIf}
  System::Free $R1
  Pop $R3
  Pop $R2
  Pop $R1
!macroend
; ---- end htFirstByteHKCU ----

!macro customUnInstall
  ${ifNot} ${isUpdated}
    Push $0
    Push $1
    Push $R0
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
    !insertmacro htFirstByteHKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${APP_ID}"
    ${if} $R0 != ""
      IntOp $R0 $R0 & 1
      ${if} $R0 == 1
        StrCpy $0 ""
      ${endIf}
    ${endIf}
    ReadEnvStr $1 APPDATA
    ${if} $0 != ""
    ${andIf} $1 != ""
    ${andIf} ${FileExists} "$1\${PRODUCT_NAME}\*.*"
      ClearErrors
      FileOpen $0 "$1\${PRODUCT_NAME}\open-at-login-removed" w
      ${ifNot} ${Errors}
        FileWrite $0 "1"
        FileClose $0
      ${endIf}
    ${endIf}
    Pop $R0
    Pop $1
    Pop $0
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${APP_ID}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${APP_ID}"
  ${endIf}
!macroend

; The installer's language: the selection dialog (nsis.displayLanguageSelector, English / 简体中文) starts on English
; instead of the system's language.
!macro preInit
  StrCpy $LANGUAGE 1033
!macroend

!ifndef BUILD_UNINSTALLER
  ; ---- Voice input (docs/VOICE_INPUT_DESIGN.md §6) ----
  ; A page after the folder: one checkbox, on by default, with a "?" that explains it (the text stays off the page).
  ; The installer only records the choice in %APPDATA%\Harness Team\voice-choice ("1" / "0"); Harness Team reads it at
  ; its first start and downloads the model in the background, so a failed download never fails the installation.
  ; An update shows no page and writes nothing: the choice made before stays. So does any installation over one that
  ; already has a choice recorded (Harness Team keeps data\voice\state.json once the user decided, here or in Settings),
  ; also when the new installer is run by hand rather than by the updater.
  !include nsDialogs.nsh
  !include LogicLib.nsh

  Var htVoiceChoice
  Var htVoiceCheck

  LangString htVoiceTitle 1033 "Optional components"
  LangString htVoiceTitle 2052 "可选组件"
  LangString htVoiceSubtitle 1033 "Choose what to set up with Harness Team."
  LangString htVoiceSubtitle 2052 "选择要随 Harness Team 一起安装的内容。"
  LangString htVoiceLabel 1033 "Voice input"
  LangString htVoiceLabel 2052 "语音输入"
  LangString htVoiceHelp 1033 "Adds a microphone next to Send. What you say is turned into text on this computer and put into the message box; recordings are not uploaded.$\r$\n$\r$\nSpeech model: SenseVoice Small by FunASR / FunAudioLLM (Alibaba Group), FunASR Model License 1.1. About 240 MB, downloaded when Harness Team first starts.$\r$\n$\r$\nYou can add or remove it later in Settings."
  LangString htVoiceHelp 2052 "在发送按钮旁加一个麦克风。说的话在这台电脑上转成文字，填进输入框；录音不上传。$\r$\n$\r$\n语音模型：SenseVoice Small，由 FunASR / FunAudioLLM（阿里巴巴）提供，FunASR 模型许可 1.1。约 240 MB，在 Harness Team 首次启动时下载。$\r$\n$\r$\n以后可以在设置里添加或删除。"

  !macro customInit
    ; "1" is also the choice of a silent first installation, which shows no pages; "keep" leaves the recorded one.
    ; A choice an earlier run of the installer left that Harness Team has not read yet (not started since) is where
    ; the checkbox starts, so installing again does not turn a "no" into a "yes" by itself.
    StrCpy $htVoiceChoice "1"
    Push $0
    Push $1
    Push $2
    ReadEnvStr $0 APPDATA
    ${if} $0 != ""
      ${if} ${FileExists} "$0\${PRODUCT_NAME}\data\voice\state.json"
        StrCpy $htVoiceChoice "keep"
      ${elseIf} ${FileExists} "$0\${PRODUCT_NAME}\voice-choice"
        ClearErrors
        FileOpen $1 "$0\${PRODUCT_NAME}\voice-choice" r
        ${ifNot} ${Errors}
          FileRead $1 $2
          FileClose $1
          StrCpy $2 $2 1
          ${if} $2 == "0"
            StrCpy $htVoiceChoice "0"
          ${endif}
        ${endif}
      ${endif}
    ${endif}
    Pop $2
    Pop $1
    Pop $0
  !macroend

  ; The page and its functions are defined where electron-builder inserts this macro (after the folder page): by then
  ; the plugins ${isUpdated} needs are declared, which they are not yet while this file is included.
  !macro customPageAfterChangeDir
    Page custom htVoicePageCreate htVoicePageLeave
    !insertmacro htVoiceFunctions
  !macroend

  !macro htVoiceFunctions
  Function htVoicePageCreate
    ${if} ${isUpdated}
    ${orIf} $htVoiceChoice == "keep"
      Abort
    ${endif}
    !insertmacro MUI_HEADER_TEXT "$(htVoiceTitle)" "$(htVoiceSubtitle)"
    nsDialogs::Create 1018
    Pop $0
    ${if} $0 == error
      Abort
    ${endif}
    ${NSD_CreateCheckbox} 0 0 90u 13u "$(htVoiceLabel)"
    Pop $htVoiceCheck
    ${if} $htVoiceChoice != "0"
      ${NSD_Check} $htVoiceCheck
    ${endif}
    ${NSD_CreateButton} 92u 0 13u 13u "?"
    Pop $0
    ${NSD_OnClick} $0 htVoiceHelpClick
    nsDialogs::Show
  FunctionEnd

  Function htVoiceHelpClick
    Pop $0
    MessageBox MB_OK|MB_ICONINFORMATION "$(htVoiceHelp)"
  FunctionEnd

  Function htVoicePageLeave
    ${NSD_GetState} $htVoiceCheck $0
    ${if} $0 == ${BST_CHECKED}
      StrCpy $htVoiceChoice "1"
    ${else}
      StrCpy $htVoiceChoice "0"
    ${endif}
  FunctionEnd
  !macroend

  !macro customInstall
    ${ifNot} ${isUpdated}
    ${andIf} $htVoiceChoice != "keep"
      Push $0
      Push $1
      ; The user's own roaming folder (where Electron keeps Harness Team's data), whatever the install mode.
      ReadEnvStr $0 APPDATA
      ${if} $0 != ""
        CreateDirectory "$0\${PRODUCT_NAME}"
        ClearErrors
        FileOpen $1 "$0\${PRODUCT_NAME}\voice-choice" w
        ${ifNot} ${Errors}
          FileWrite $1 "$htVoiceChoice"
          FileClose $1
        ${endIf}
      ${endif}
      Pop $1
      Pop $0
    ${endIf}
  !macroend
!endif
