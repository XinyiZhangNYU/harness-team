# SenseVoice Small 许可记录

记录日期：2026-11-23。用途：语音输入（`docs/VOICE_INPUT_DESIGN.md`）的合规留存。

## 使用的权重

- 模型：SenseVoice Small，FunASR / FunAudioLLM（阿里巴巴）。模型卡：https://huggingface.co/FunAudioLLM/SenseVoiceSmall
- 实际下载：sherpa-onnx 的 int8 转换版，转换自官方权重，固定到一个修订版本：
  `https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`，revision `2365baeacb507f821a0c8120fcee3d484dba7a07`。
  - `model.int8.onnx`：239,233,841 字节，SHA-256 `c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51`
  - `tokens.txt`：315,894 字节，SHA-256 `f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc`
- 不使用 sherpa-onnx 发布页上的 `…-2025-09-09` 版：它转换自第三方 ASLP-lab 的粤语微调版（`WSYue-ASR/sensevoice_small_yue`），不是官方权重。

## 许可

- 权重：FunASR 模型开源许可协议 1.1（原文存档：`FUNASR_MODEL_LICENSE_1.1.txt`，取自 https://github.com/modelscope/FunASR/blob/main/MODEL_LICENSE ）。
  - §2.1 允许使用、复制、修改、分享；§2.2 要求注明出处和作者，保留模型名称。
  - §3「仅作为参考和学习使用」；§6 修订后自动生效；§7 适用法律为未填写的占位符。
- 运行库：sherpa-onnx-node / sherpa-onnx-win-x64，Apache-2.0；内含 ONNX Runtime（MIT）。

## 维护者对商用的公开答复

- SenseVoice issue #286（已关闭）：https://github.com/QwenAudio/SenseVoice/issues/286 。提问者计划在收费的 Windows 桌面软件里做本地转写。维护者 LauraGPT 于 2026-05-20 答复：FunASR 自家模型（含 SenseVoice）在注明出处、保留模型名称的前提下可以商用，该用法可以。
- SenseVoice issue #334（仍开放）：https://github.com/QwenAudio/SenseVoice/issues/334 。专门询问 §3 是否限制商用。同一维护者于 2026-07-26 答复 §3 是免责声明、不构成禁止商用；2026-08-29 重新打开该 issue，说明这一答复不能代替许可方 / 核心维护者的最终确认。

结论：目前依据是维护者的公开答复，尚无许可方书面最终确认。Harness Team 免费分发，按 §2.2 署名（`NOTICE`、设置页说明、下载目录里的 `NOTICE.txt`）。如改为收费发行，发布前请法务复核 §3 和 §6，并跟进 #334。
