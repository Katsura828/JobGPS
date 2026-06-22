const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

try { require('dotenv').config(); } catch (e) {}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ============================================================
// FIXED CAPABILITY TAXONOMY — 统一能力标签库
// ============================================================
const CAPABILITY_TAXONOMY = [
  '产品基础认知',
  '数据分析',
  'AI技术理解',
  '用户研究',
  '产品设计',
  '沟通协作',
  '项目管理',
  '商业思维',
  '技术架构理解',
  '增长运营',
  '行业认知',
  '逻辑思维',
];

// Dimension weights for composite score (must sum to 1.0)
const DIMENSION_WEIGHTS = {
  '产品基础认知': 0.12,
  '数据分析': 0.12,
  'AI技术理解': 0.10,
  '用户研究': 0.10,
  '产品设计': 0.10,
  '沟通协作': 0.08,
  '项目管理': 0.08,
  '商业思维': 0.08,
  '技术架构理解': 0.08,
  '增长运营': 0.06,
  '行业认知': 0.04,
  '逻辑思维': 0.04,
};

// Scoring rubric — deterministic mapping from extraction signals to scores
function computeScoreFromExtraction(extraction) {
  // extraction: { coverage, positiveCount, negativeCount, evidenceDepth }
  const { coverage, positiveCount, negativeCount, evidenceDepth } = extraction;

  if (coverage === 0) return 0; // not covered at all

  const pos = positiveCount || 0;
  const neg = negativeCount || 0;
  const depth = evidenceDepth || 0; // 0=shallow, 1=deep

  // Base score from coverage
  let raw = 0;

  if (pos >= 3 && neg === 0 && depth >= 0.7) raw = 5;
  else if (pos >= 2 && neg <= 1 && depth >= 0.5) raw = 4;
  else if (pos >= 1 && neg <= 2 && depth >= 0.3) raw = 3;
  else if (pos === 0 && neg >= 2) raw = 1.5;
  else if (pos === 0 && neg === 1) raw = 2;
  else raw = 2.5;

  // Apply coverage factor — partially covered topics get penalty
  raw = raw * (0.5 + coverage * 0.5);

  // Round to integer 1-5
  return Math.max(1, Math.min(5, Math.round(raw)));
}

// ============================================================
// CACHE — Input hash → cached result
// ============================================================
const CACHE_DIR = path.join(__dirname, '.cache');
const USAGE_DIR = path.join(__dirname, '.usage');
if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
if (!fs.existsSync(USAGE_DIR)) fs.mkdirSync(USAGE_DIR, { recursive: true });

// ============================================================
// USAGE TRACKING — Per-client free usage limit (3 uses)
// ============================================================
const FREE_USAGE_LIMIT = 3;
const usageMap = new Map(); // clientId -> { count: number, firstSeen: ISO string }

function getUsageFilePath(clientId) {
  const hash = crypto.createHash('sha256');
  hash.update('usage_' + clientId.trim());
  return path.join(USAGE_DIR, hash.digest('hex').slice(0, 16) + '.json');
}

function loadUsageFromDisk() {
  try {
    const files = fs.readdirSync(USAGE_DIR);
    files.forEach(f => {
      if (f.endsWith('.json')) {
        try {
          const data = JSON.parse(fs.readFileSync(path.join(USAGE_DIR, f), 'utf-8'));
          if (data.clientId && typeof data.count === 'number') {
            usageMap.set(data.clientId, { count: data.count, firstSeen: data.firstSeen });
          }
        } catch (e) { /* ignore corrupt file */ }
      }
    });
    console.log(`   免费使用记录: 已加载 ${usageMap.size} 个用户`);
  } catch (e) { /* ignore */ }
}

function saveUsageToDisk(clientId, usageData) {
  try {
    const filePath = getUsageFilePath(clientId);
    fs.writeFileSync(filePath, JSON.stringify({
      clientId,
      count: usageData.count,
      firstSeen: usageData.firstSeen,
    }, null, 2), 'utf-8');
  } catch (e) { /* ignore */ }
}

function getUsage(clientId) {
  if (!clientId) return { count: 0, remaining: FREE_USAGE_LIMIT, limit: FREE_USAGE_LIMIT };
  const usage = usageMap.get(clientId);
  if (!usage) return { count: 0, remaining: FREE_USAGE_LIMIT, limit: FREE_USAGE_LIMIT };
  return {
    count: usage.count,
    remaining: Math.max(0, FREE_USAGE_LIMIT - usage.count),
    limit: FREE_USAGE_LIMIT,
    firstSeen: usage.firstSeen,
  };
}

function incrementUsage(clientId) {
  if (!clientId) return;
  let usage = usageMap.get(clientId);
  if (!usage) {
    usage = { count: 0, firstSeen: new Date().toISOString() };
  }
  usage.count += 1;
  usageMap.set(clientId, usage);
  saveUsageToDisk(clientId, usage);
}

const cacheMap = new Map(); // in-memory cache

function getCacheKey(jobTitle, interviewNotes) {
  const hash = crypto.createHash('sha256');
  hash.update(jobTitle.trim() + '|||' + interviewNotes.trim());
  return hash.digest('hex').slice(0, 16);
}

function loadCacheFromDisk() {
  try {
    const files = fs.readdirSync(CACHE_DIR);
    files.forEach(f => {
      if (f.endsWith('.json')) {
        const key = f.replace('.json', '');
        const data = JSON.parse(fs.readFileSync(path.join(CACHE_DIR, f), 'utf-8'));
        cacheMap.set(key, data);
      }
    });
    console.log(`   缓存: 已加载 ${cacheMap.size} 条记录`);
  } catch (e) { /* ignore */ }
}

function saveCacheToDisk(key, data) {
  try {
    fs.writeFileSync(path.join(CACHE_DIR, key + '.json'), JSON.stringify(data, null, 2), 'utf-8');
  } catch (e) { /* ignore */ }
}

// ============================================================
// RULE ENGINE — Deterministic scoring
// ============================================================
function runRuleEngine(extractionResult, jobTitle) {
  const capabilityExtractions = extractionResult.capabilityExtractions || {};
  const capabilities = [];
  const gaps = [];

  let totalWeightedScore = 0;
  let totalWeight = 0;

  CAPABILITY_TAXONOMY.forEach(capName => {
    const ext = capabilityExtractions[capName];
    if (!ext || ext.coverage === 0) {
      // Not covered in interview — skip from scoring but mark as potential gap
      return;
    }

    const score = computeScoreFromExtraction(ext);
    const weight = DIMENSION_WEIGHTS[capName] || 0.08;
    totalWeightedScore += score * 20 * weight;
    totalWeight += weight;

    const isWeakness = score < 3;

    capabilities.push({
      name: capName,
      score,
      comment: buildComment(score, ext),
      isWeakness,
      improvementValue: buildImprovementValue(capName, score),
      evidenceChain: {
        userAnswer: ext.evidenceQuotes && ext.evidenceQuotes.length > 0
          ? ext.evidenceQuotes.join('；')
          : '面经中未明确提及该能力的相关内容',
        checklist: ext.expectedPoints || buildChecklist(capName),
        missingPoints: ext.missingPoints || (isWeakness ? buildDefaultMissing(capName) : []),
        goodExample: '', // filled by generation phase
        scoringRationale: '', // filled by generation phase
      },
    });

    if (isWeakness) {
      gaps.push({
        name: capName,
        currentLevel: score * 20,
        targetLevel: Math.min(100, score * 20 + 25 + (5 - score) * 10),
        timeInvestment: Math.round(10 + (5 - score) * 8),
        roi: score <= 2 ? 5 : score === 3 ? 4 : 3,
        priority: score <= 2 ? '高' : '中',
        why: ext.weaknessIndicators && ext.weaknessIndicators.length > 0
          ? ext.weaknessIndicators.join('；')
          : `${capName}方面表现不足`,
        improvement: buildImprovementValue(capName, score),
      });
    }
  });

  // Sort gaps by priority + ROI
  gaps.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority === '高' ? -1 : 1;
    return b.roi - a.roi;
  });

  // Compute composite score
  const compositeScore = totalWeight > 0
    ? Math.round(totalWeightedScore / totalWeight)
    : 50;

  return {
    capabilities,
    topGaps: gaps.slice(0, 4),
    compositeScore,
    percentile: Math.round(compositeScore * 0.7),
    topStrengths: capabilities.filter(c => !c.isWeakness).sort((a, b) => b.score - a.score).slice(0, 3).map(c => ({ name: c.name, score: c.score })),
    keyGaps: capabilities.filter(c => c.isWeakness).sort((a, b) => a.score - b.score).slice(0, 3).map(c => ({ name: c.name, score: c.score })),
  };
}

function buildComment(score, ext) {
  const posCount = ext.positiveCount || 0;
  const negCount = ext.negativeCount || 0;
  if (score >= 5) return '表现优秀，有深度理解与实践经验';
  if (score >= 4) return '表现良好，具备扎实基础';
  if (score >= 3) return '基本合格，有认知但深度不足';
  if (score >= 2) return '存在明显短板，缺乏系统理解';
  return '严重不足，几乎无法回答相关问题';
}

function buildImprovementValue(capName, score) {
  const vals = {
    '产品基础认知': '建立系统产品思维框架，提升方案说服力',
    '数据分析': '掌握数据驱动决策能力，增强量化论证',
    'AI技术理解': '准确评估AI技术方案可行性，降低项目风险',
    '用户研究': '深入理解用户需求，设计更贴合用户的产品',
    '产品设计': '提升产品交互设计能力，优化用户体验',
    '沟通协作': '提升跨团队沟通效率，推动项目落地',
    '项目管理': '掌握项目推进方法论，确保按时交付',
    '商业思维': '提升商业敏锐度，做出更有价值的决策',
    '技术架构理解': '与工程师高效沟通，准确评估技术成本',
    '增长运营': '掌握增长方法论，推动产品数据提升',
    '行业认知': '建立行业深度认知，预判趋势与机会',
    '逻辑思维': '提升结构化思维，增强问题拆解与分析能力',
  };
  return vals[capName] || '补强此能力可提升面试竞争力';
}

function buildChecklist(capName) {
  const lists = {
    '产品基础认知': ['能清晰定义产品核心价值', '理解产品生命周期各阶段', '掌握需求优先级排序方法', '能区分用户需求与产品需求'],
    '数据分析': ['能定义核心指标（如DAU、留存率）', '掌握AB测试实验设计方法', '了解统计显著性判断标准', '能结合定性+定量数据综合判断'],
    'AI技术理解': ['理解常见AI技术（RAG、Fine-tuning等）', '能评估AI技术方案的可行性', '了解AI产品的数据需求', '清楚AI产品的局限性与风险'],
    '用户研究': ['掌握用户访谈技巧', '能设计用户调研方案', '会使用用户体验地图', '善于从用户反馈中提炼洞察'],
    '产品设计': ['理解设计原则（一致性、反馈等）', '能使用原型工具表达想法', '关注产品细节与交互体验', '了解设计系统与组件化思维'],
    '沟通协作': ['能清晰表达产品方案', '善于跨部门沟通协调', '能有效管理干系人预期', '会撰写高质量PRD文档'],
    '项目管理': ['了解敏捷开发流程', '能制定合理的项目排期', '善于识别与管理项目风险', '会使用项目管理工具'],
    '商业思维': ['理解商业模式画布', '关注市场与竞品动态', '能从ROI角度评估需求', '了解产品定价与盈利模型'],
    '技术架构理解': ['了解前后端基本概念', '理解API与微服务架构', '清楚技术选型的决策因素', '能与工程师讨论技术方案'],
    '增长运营': ['理解AARRR增长模型', '了解常见的增长策略', '能设计增长实验', '关注产品关键漏斗指标'],
    '行业认知': ['关注行业动态与趋势', '了解主要竞品与差异化', '能分析行业政策影响', '有行业人脉或信息渠道'],
    '逻辑思维': ['能结构化拆解复杂问题', '表达有清晰的逻辑链条', '善于归纳总结与抽象', '能从多角度分析问题'],
  };
  return lists[capName] || ['具备该能力的基本素养', '能在工作中应用相关知识'];
}

function buildDefaultMissing(capName) {
  const defaults = {
    '产品基础认知': ['未展示系统化产品思维', '缺少需求优先级判断方法'],
    '数据分析': ['未展示数据驱动决策能力', '缺少AB测试或统计知识'],
    'AI技术理解': ['对AI技术概念理解不到位', '缺少技术方案评估能力'],
  };
  return defaults[capName] || ['该能力维度表现不足'];
}

// ============================================================
// LLM PROMPTS — Extraction + Generation (temp=0)
// ============================================================

const EXTRACTION_PROMPT = `你是一个精确的信息提取器。你的任务是从面试面经中提取结构化的能力覆盖信息。

## 能力标签库（只能从以下标签中选择）
${CAPABILITY_TAXONOMY.map((c, i) => `${i + 1}. ${c}`).join('\n')}

## 提取要求
针对每个能力标签，判断在面经中是否被覆盖（coverage: 0=完全未覆盖, 0.5=部分覆盖, 1=充分覆盖）。
同时提取：
- positiveCount: 回答正确的次数
- negativeCount: 回答错误或不完整的次数
- evidenceDepth: 回答深度 (0=浅层, 0.5=中等, 1=深度)
- evidenceQuotes: 从面经原文中提取的关键回答（1-3句）
- weaknessIndicators: 表现不佳的具体表现（如有）
- expectedPoints: 该能力面试官期望的考察点（3-4项）

## 重要
- 只提取面经中明确出现的内容，不要推测
- 严格使用上述能力标签库中的标签名称，不要创造新标签
- 对未覆盖的能力，设置 coverage=0，其他字段为空

## 输出格式（纯JSON，无其他文字）
{
  "capabilityExtractions": {
    "产品基础认知": {
      "coverage": 0.8,
      "positiveCount": 2,
      "negativeCount": 1,
      "evidenceDepth": 0.5,
      "evidenceQuotes": ["面试官问产品生命周期时我准确描述了四个阶段"],
      "weaknessIndicators": ["未能举例说明"],
      "expectedPoints": ["清晰定义产品核心价值", "理解产品生命周期各阶段"]
    }
  },
  "highlights": ["表现亮点1", "表现亮点2"],
  "lowlights": ["不足1", "不足2"],
  "overallSummary": "一句话概括面试整体表现（不含分数）",
  "recommendation": "一句话提升建议"
}`;

const GENERATION_PROMPT = `你是一个面试教练。根据确定性评分结果，为每个能力生成证据链解释，并生成学习计划。

## 输入说明
- 能力评分由规则引擎计算（非LLM生成），你不需要修改或质疑分数
- 你只需要为每个能力补充 goodExample 和 scoringRationale
- 你需要生成两个版本的4周学习计划

## 生成要求

### 证据链补充
为每个能力补充：
- goodExample: 如果面试官考察该能力，一个优秀的回答应该是什么样的（50-150字）
- scoringRationale: 解释该分数——为什么是这个分而不是更高/更低（30-80字）

### 学习计划（仅快速补短版）
- 4周计划，集中火力补强最大的2-3个短板
- 每周 3-5 个任务，每个任务格式：{ "id": "task_fast_W{周}_N{序号}", "text": "具体可执行的任务描述" }

### 输出格式（纯JSON，无其他文字）
{
  "capabilityDetails": {
    "能力名称": {
      "goodExample": "优秀回答示例",
      "scoringRationale": "评分依据说明"
    }
  },
  "fastTrack": {
    "name": "快速补短版",
    "description": "集中火力攻克最大短板",
    "weeks": [
      {
        "week": 1,
        "title": "第1周主题",
        "tasks": [{"id": "task_fast_w1_1", "text": "具体任务描述"}],
        "goal": "本周目标"
      }
    ]
  }
}`;

// ============================================================
// LLM CALL — With structured output enforcement
// ============================================================
async function callLLM(apiKey, provider, systemPrompt, userMessage) {
  if (provider === 'deepseek') {
    const resp = await fetch('https://api.deepseek.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: 'deepseek-chat',
        max_tokens: 8192,
        temperature: 0,
        top_p: 1,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessage },
        ],
      }),
    });
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw { status: resp.status, body: errBody };
    }
    const data = await resp.json();
    return data?.choices?.[0]?.message?.content || '';
  } else {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 8192,
        temperature: 0,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMessage }],
      }),
    });
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw { status: resp.status, body: errBody };
    }
    const data = await resp.json();
    return data?.content?.[0]?.text || '';
  }
}

function parseJSON(text) {
  try { return JSON.parse(text); } catch {}
  const m = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (m) { try { return JSON.parse(m[1].trim()); } catch {} }
  const m2 = text.match(/\{[\s\S]*\}/);
  if (m2) { try { return JSON.parse(m2[0]); } catch {} }
  return null;
}

// ============================================================
// MAIN API ENDPOINT
// ============================================================
app.post('/api/analyze', async (req, res) => {
  const { jobTitle, interviewNotes, provider, clientId } = req.body;

  if (!jobTitle || !interviewNotes) {
    return res.status(400).json({ error: '请填写目标岗位和面经内容后再提交。' });
  }

  // === USAGE CHECK ===
  if (clientId) {
    const usage = getUsage(clientId);
    if (usage.remaining <= 0) {
      return res.status(403).json({
        error: '功能开发中',
        usage: { count: usage.count, remaining: 0, limit: FREE_USAGE_LIMIT },
      });
    }
  }

  const aiProvider = provider || 'anthropic';
  // 优先使用服务器端环境变量中的 Key（新用户前3次免费使用）
  let apiKey;
  if (aiProvider === 'deepseek') {
    apiKey = process.env.DEEPSEEK_API_KEY;
  } else {
    apiKey = process.env.ANTHROPIC_API_KEY;
  }

  if (!apiKey) {
    return res.status(500).json({ error: '服务暂未开放，请稍后再试。' });
  }
  apiKey = apiKey.trim();

  // === CACHE CHECK ===
  const cacheKey = getCacheKey(jobTitle, interviewNotes);
  if (cacheMap.has(cacheKey)) {
    console.log(`   ✅ 命中缓存: ${cacheKey}`);
    // 缓存命中也计入使用次数（因为用户确实发起了分析请求）
    if (clientId) incrementUsage(clientId);
    const result = cacheMap.get(cacheKey);
    const usage = getUsage(clientId);
    return res.json({ ...result, usage: { remaining: usage.remaining, limit: usage.limit } });
  }

  const userMessage = `【目标岗位】${jobTitle}\n\n【面试复盘/面经内容】\n${interviewNotes}`;

  try {
    // === PHASE 1: Extraction (temp=0) ===
    console.log('   📝 Phase 1: 提取能力覆盖信息…');
    const extractionText = await callLLM(apiKey, aiProvider, EXTRACTION_PROMPT, userMessage);
    const extraction = parseJSON(extractionText);

    if (!extraction || !extraction.capabilityExtractions) {
      console.error('Extraction parse failed:', extractionText.slice(0, 300));
      return res.status(502).json({ error: 'AI 提取阶段返回格式异常，请重试。' });
    }

    // === PHASE 2: Rule Engine (deterministic) ===
    console.log('   ⚙️  Phase 2: 规则引擎评分…');
    const ruleResult = runRuleEngine(extraction, jobTitle);

    // === PHASE 3: Generation (temp=0) ===
    console.log('   ✨ Phase 3: 生成证据链与学习计划…');
    const genInput = {
      jobTitle,
      scores: ruleResult.capabilities.map(c => ({
        name: c.name,
        score: c.score,
        isWeakness: c.isWeakness,
        evidenceChain: { userAnswer: c.evidenceChain.userAnswer },
      })),
    };
    const generationText = await callLLM(apiKey, aiProvider, GENERATION_PROMPT,
      `根据以下能力评分结果，生成证据链解释和学习计划：\n\n${JSON.stringify(genInput, null, 2)}`);
    const generation = parseJSON(generationText);

    if (!generation) {
      console.error('Generation parse failed:', generationText.slice(0, 300));
    }

    // === ASSEMBLE FINAL RESULT ===
    const details = (generation && generation.capabilityDetails) || {};
    ruleResult.capabilities = ruleResult.capabilities.map(c => ({
      ...c,
      evidenceChain: {
        ...c.evidenceChain,
        goodExample: (details[c.name] && details[c.name].goodExample) || '',
        scoringRationale: (details[c.name] && details[c.name].scoringRationale) || '',
      },
    }));

    // Build study plan — fastTrack + balanced, no resource links
    const defaultPlan = (name, desc) => ({
      name, description: desc,
      weeks: [1, 2, 3, 4].map(w => ({
        week: w, title: `第${w}周`,
        tasks: [{ id: `task_w${w}_1`, text: '根据能力诊断结果进行针对性学习' }],
        goal: '逐步提升相关能力',
      })),
    });

    const ensurePlan = (plan, defaultName, defaultDesc) => {
      if (!plan || !plan.weeks || plan.weeks.length === 0) {
        return defaultPlan(defaultName, defaultDesc);
      }
      return {
        name: plan.name || defaultName,
        description: plan.description || defaultDesc,
        weeks: plan.weeks.map((w, wi) => ({
          week: w.week || wi + 1,
          title: w.title || `第${wi + 1}周`,
          tasks: (w.tasks || []).map((t, ti) => ({
            id: t.id || `task_w${wi + 1}_${ti + 1}`,
            text: t.text || (typeof t === 'string' ? t : ''),
          })),
          goal: w.goal || '',
        })),
      };
    };

    const fastTrack = ensurePlan(
      (generation && generation.fastTrack),
      '快速补短版', '集中火力攻克最大短板'
    );

    const result = {
      summary: extraction.overallSummary || '分析完成',
      competitivenessScore: ruleResult.compositeScore,
      percentile: ruleResult.percentile,
      topStrengths: ruleResult.topStrengths,
      keyGaps: ruleResult.keyGaps,
      recommendation: extraction.recommendation || '建议针对性补强短板',
      capabilities: ruleResult.capabilities,
      highlights: extraction.highlights || [],
      lowlights: extraction.lowlights || [],
      roleProfile: {
        summary: `${jobTitle}岗位综合能力画像`,
        dimensions: CAPABILITY_TAXONOMY.map(name => {
          const cap = ruleResult.capabilities.find(c => c.name === name);
          return {
            name,
            importance: DIMENSION_WEIGHTS[name] >= 0.10 ? '高' : DIMENSION_WEIGHTS[name] >= 0.08 ? '中' : '低',
            frequency: '常见',
            userLevel: cap ? cap.score * 20 : 0,
            requirementLevel: 80,
          };
        }),
      },
      topGaps: ruleResult.topGaps,
      studyPlan: { fastTrack },
      _cacheKey: cacheKey, // Included for debugging
    };

    // === CACHE ===
    cacheMap.set(cacheKey, result);
    saveCacheToDisk(cacheKey, result);
    console.log(`   💾 已缓存: ${cacheKey}`);

    // === USAGE INCREMENT ===
    if (clientId) incrementUsage(clientId);
    const usage = getUsage(clientId);
    result.usage = { remaining: usage.remaining, limit: usage.limit };

    return res.json(result);
  } catch (err) {
    console.error('Analysis error:', err);
    if (err.status === 401) {
      const name = aiProvider === 'deepseek' ? 'DeepSeek' : 'Anthropic';
      return res.status(401).json({ error: `${name} API Key 无效，请检查后重试。` });
    }
    if (err.status === 429) {
      return res.status(429).json({ error: '请求过于频繁，请稍后重试。' });
    }
    if (err.status === 402) {
      return res.status(402).json({ error: '账户余额不足，请充值后重试。' });
    }
    return res.status(502).json({ error: `服务异常，请稍后重试。` });
  }
});

// ============================================================
// CACHE MANAGEMENT ENDPOINTS
// ============================================================
app.get('/api/cache/stats', (req, res) => {
  res.json({ count: cacheMap.size, keys: [...cacheMap.keys()] });
});

app.delete('/api/cache', (req, res) => {
  cacheMap.clear();
  try {
    const files = fs.readdirSync(CACHE_DIR);
    files.forEach(f => fs.unlinkSync(path.join(CACHE_DIR, f)));
  } catch (e) {}
  res.json({ message: 'Cache cleared' });
});

// ============================================================
// USAGE ENDPOINT
// ============================================================
app.get('/api/usage', (req, res) => {
  const clientId = req.query.clientId || '';
  if (!clientId) {
    return res.json({ count: 0, remaining: FREE_USAGE_LIMIT, limit: FREE_USAGE_LIMIT });
  }
  const usage = getUsage(clientId);
  res.json(usage);
});

// ============================================================
// START SERVER
// ============================================================
app.listen(PORT, () => {
  const hasAnthropic = !!process.env.ANTHROPIC_API_KEY;
  const hasDeepSeek = !!process.env.DEEPSEEK_API_KEY;
  loadCacheFromDisk();
  loadUsageFromDisk();
  console.log(`\n🧠 JobGPS AI — 确定性评分架构`);
  console.log(`   地址: http://localhost:${PORT}`);
  console.log(`   评分: 规则引擎 (确定性) | LLM: 提取+解释 (temp=0)`);
  console.log(`   能力标签库: ${CAPABILITY_TAXONOMY.length}个固定标签`);
  console.log(`   免费使用: 每用户 ${FREE_USAGE_LIMIT} 次 | 服务器端 Key: ${hasAnthropic || hasDeepSeek ? '✅ 已配置' : '⚠️  未配置'}`);
  console.log();
});
