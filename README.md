# JobGPS AI — AI 面试教练

把面试复盘变成能力诊断、证据链评分和可执行的学习计划。

## 功能

- 📊 **5个Tab**：总览 / 能力分析 / 短板分析 / 学习计划 / 历史记录
- 🏆 **竞争力评分卡**：SVG 环形图 + 超越 X% 候选人
- 🔍 **证据链评分系统**：每个评分附带 checklist、遗漏点、优秀示例和评分依据
- 🎯 **雷达图**：用户水平 vs 岗位要求（ECharts）
- ✅ **可勾选学习计划**：任务 checkbox + 进度条，自动保存到浏览器
- 💾 **SHA256 缓存**：相同输入秒出结果，完全一致
- ⚙️ **确定性评分**：规则引擎计算分数，LLM 只负责提取和解释

## 技术架构

```
用户输入
  ↓
📝 Phase 1: LLM 提取 (temperature=0) → 从面经提取能力覆盖
  ↓
⚙️ Phase 2: 规则引擎 (确定性) → 计算 1-5 分 + 复合竞争力分
  ↓
✨ Phase 3: LLM 生成 (temperature=0) → 证据链 + 学习计划
  ↓
💾 缓存 → 同输入秒出且一致
```

## 快速开始

```bash
npm install
npm start
# 打开 http://localhost:3000
```

## 配置 API Key

### 方式一：浏览器（推荐）
打开页面 → ⚙️ API 设置 → 选择 Anthropic 或 DeepSeek → 填入 Key  
Key 仅保存在浏览器本地，不会上传到服务器。

### 方式二：服务器环境变量
```bash
cp .env.example .env
# 编辑 .env 填入 Key
ANTHROPIC_API_KEY=sk-ant-...
# 或
DEEPSEEK_API_KEY=sk-...
```

## 技术栈

- Express (Node.js)
- 原生 HTML/CSS/JS（零构建步骤）
- ECharts（雷达图）
- Anthropic Claude / DeepSeek API

## License

MIT
