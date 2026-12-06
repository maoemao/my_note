import TurndownService from 'turndown'
// @ts-expect-error turndown-plugin-gfm lacks bundled types
import { gfm } from 'turndown-plugin-gfm'

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
})

turndown.use(gfm)

turndown.remove(['script', 'style', 'noscript', 'iframe'])

export function htmlToMarkdown(html: string): string {
  if (!html || !html.trim()) return ''
  try {
    const md = turndown.turndown(html).trim()
    // 防止 Turndown 将 URL 路径里的下划线转义为 \_ 导致链接损坏
    return md.replace(/https?:\/\/[^\s)>\]"'`]+/g, (url) => url.replace(/\\_/g, '_'))
  } catch {
    return ''
  }
}

export const SAMPLE_PRESETS = [
  {
    label: '一页大杂烩（凭据+待办+书签+杂记）',
    raw_html: '',
    raw_text: `公司内网 Jenkins 构建后台
网址：https://ci.internal.example.com/login
账号：dev_zhangsan
密码：K9#mP2!xQ8vL
备注：发版打包和查看前端构建日志用

明天下午 3 点记得找产品经理核对支付弹窗文案
本周五下班前把 Q4 复盘 PPT 发给王总

这个 SQLite FTS5 中文分词踩坑指南写得很好：https://sqlite.org/fts5.html

今天排查线上白屏问题记录：
原因是因为旧版本 Safari 不支持正则表达式后行断言 (?<=...)，构建产物里有一个第三方依赖没经过 Babel 转译。
解决方案：在 vite.config.ts 的 build.target 里显式指定 safari14，并在 optimizeDeps 中包含该依赖。`,
  },
  {
    label: '网页富文本粘贴示例',
    raw_html: `<h2>8G Mac 本地大模型部署调优笔记</h2>
<p>在 <strong>8GB 内存</strong> 的 Apple Silicon Mac 上运行 Ollama，核心是控制显存与 KV Cache：</p>
<ul>
  <li>首选 <code>qwen3.5:4b</code>，兼顾中文分类与 JSON 稳定性</li>
  <li>每次调用设置 <code>keep_alive: "15s"</code>，用完立刻释放内存</li>
  <li>锁定上下文窗口 <code>num_ctx: 4096</code>，防止 OOM</li>
</ul>
<p>参考官方文档：<a href="https://github.com/ollama/ollama/blob/main/docs/api.md">Ollama API 文档</a></p>
<p>下周一上午 10:00 压测一次 2B 与 4B 模型的速度对比。</p>`,
    raw_text: `8G Mac 本地大模型部署调优笔记

在 8GB 内存 的 Apple Silicon Mac 上运行 Ollama，核心是控制显存与 KV Cache：
- 首选 qwen3.5:4b，兼顾中文分类与 JSON 稳定性
- 每次调用设置 keep_alive: "15s"，用完立刻释放内存
- 锁定上下文窗口 num_ctx: 4096，防止 OOM

参考官方文档：Ollama API 文档 (https://github.com/ollama/ollama/blob/main/docs/api.md)

下周一上午 10:00 压测一次 2B 与 4B 模型的速度对比。`,
  },
]
