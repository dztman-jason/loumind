# 用到的开源项目 / Third-party software

| 项目 | 用途 | 许可 |
|---|---|---|
| [MuPDF](https://mupdf.com/)（`mupdf`） | 读取和显示 PDF | AGPL-3.0-or-later |
| [espeak-ng](https://github.com/espeak-ng/espeak-ng)（包含在 sherpa-onnx 和语音数据里） | 朗读英文时的发音 | GPL-3.0-or-later |
| [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)（`sherpa-onnx-node`） | 朗读 | Apache-2.0 |
| [ONNX Runtime](https://github.com/microsoft/onnxruntime)（`onnxruntime-web`） | 文字识别 | MIT |
| [Kokoro-82M v1.1-zh](https://huggingface.co/hexgrad/Kokoro-82M-v1.1-zh) | 语音模型（`models/tts/`，另外下载） | Apache-2.0 |
| [PP-OCRv6 small](https://huggingface.co/PaddlePaddle) | 文字识别模型（`models/ocr/`） | Apache-2.0 |
| [Electron](https://www.electronjs.org/) | PC 版的窗口 | MIT，另含 Chromium 等组件的许可 |

各项目的许可全文在它们自己的文件夹里（`node_modules/`、`models/tts/LICENSE`，PC 版见安装目录）。
