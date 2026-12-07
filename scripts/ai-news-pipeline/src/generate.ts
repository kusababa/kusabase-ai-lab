// スコア上位の候補をClaude(Sonnet)で構造化生成し、記事Markdown下書きとして書き出す

import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { GENERATION_MODEL, requestJson } from './claude-client'
import { ARTICLES_DIR } from './storage'
import { CATEGORIES } from '../../../src/consts'
import type { DraftManifestEntry, GeneratedArticle, PipelineError, ScoredItem } from './types'

// src/content/config.ts の articles コレクションスキーマと同期させること（フィールド追加時は両方更新する）
const articleFrontmatterSchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  publishDate: z.coerce.date(),
  category: z.enum(['News', 'AI Agents', 'Automation', 'Medical AI', 'Development', 'Weekly AI']),
  tags: z.array(z.string()).min(1),
  // PR自動マージ＝即公開の運用にするため、生成段階からdraft: falseで生成する。
  // 自動公開を止めたい場合はリポジトリ変数 AUTO_MERGE=false でPR作成止まりにする（ai-news-pipeline.yml参照）
  draft: z.literal(false),
  author: z.string().min(1),
})

// AIが生成したJSONの構造検証（空セクションや要点数の不足を公開前に弾く）
const generatedArticleSchema = z.object({
  keyPoints: z.array(z.string().min(1)).length(3),
  sections: z.object({
    summary: z.string().min(1),
    whatChanged: z.string().min(1),
    useCases: z.string().min(1),
    kusabasePerspective: z.string().min(1),
    forecast: z.string().min(1),
  }),
})

const SYSTEM_PROMPT = `あなたはAIメディア「KusaBase AI Lab」の編集記者です。与えられたAIニュース1件をもとに、記事をJSON形式のみで出力してください（説明文やコードフェンスは不要です）。

## 読者と記事の狙い
- 読者: AIに関心のある日本の開発者と、技術寄りのビジネスパーソン。スマホで読むことも多い
- 狙い: ニュースを伝えるだけでなく、読み終えたときに「これ、自分ならこう使えそう」「試してみたい」と想像が広がり、ワクワクする記事にする
- 単なる翻訳・要約の転載は禁止。KusaBase編集部ならではの視点を必ず入れる（ニュース転載サイト化を避ける）

## 長さ（長くなりすぎないこと）
本文全体で1,200〜1,800字程度に収める。各セクションの目安:
- summary（ニュース概要）: 150〜250字
- whatChanged（何が変わったのか）: 200〜350字
- useCases（こんな使い方ができる）: 300〜500字
- kusabasePerspective（KusaBase視点の考察）: 200〜350字
- forecast（今後の予測）: 100〜200字

## 読みやすさのルール（厳守）
- 各セクションの本文はMarkdownで書く。\`#\` と \`##\` の見出しは使わない（見出しはシステム側で付与する）
- 1段落は2〜3文・120字程度まで。段落と段落の間は必ず空行（\\n\\n）を入れる
- 3つ以上の項目を並べるときは箇条書き（"- "）にする
- 太字（**…**）は1セクションにつき1〜2箇所、本当に大事な一言だけに使う
- 専門用語や英語の機能名は、初出時に括弧などで短く補足する
- 文体は「だ・である」調。硬すぎず、読者に語りかけるような温度感で書く

## useCases（こんな使い方ができる）の書き方
- 具体的な活用シーンを2〜3個挙げる。それぞれ「### 」で始まる短い小見出し（例: "### 朝のSlackでバグ修正を頼んでおく"）を付け、その下に2〜3文で「誰が・どんな場面で・どう使うと・何がうれしいか」を描く
- 個人開発者・チーム開発・業務改善など、なるべく異なる立場のシーンにする
- 発表内容から合理的に想像できる範囲にとどめ、「〜できそうだ」「〜に使えるかもしれない」など推測と分かる表現にする。発表にない機能を事実のように書かない

## keyPoints（この記事のポイント）
- 記事の要点を3つ、各40字以内の1文で書く（箇条書き記号は付けない）

## その他
- categoryは次のいずれか1つを選ぶこと（括弧内は説明）:
${CATEGORIES.map((c) => `  - ${c.name}（${c.description}）`).join('\n')}
- slugは英数字とハイフンのみのkebab-case（日本語不可、例: "claude-code-mcp-update"）
- tagsは3〜6個、日本語可
- descriptionは検索結果・SNSに表示される説明文として120字程度

## 出力JSON形式
{
  "title": "",
  "description": "",
  "category": "",
  "tags": [""],
  "slug": "",
  "keyPoints": ["", "", ""],
  "sections": {
    "summary": "",
    "whatChanged": "",
    "useCases": "",
    "kusabasePerspective": "",
    "forecast": ""
  }
}`

// 箇条書き・引用・見出し・表・コードブロックなど、段落分割の対象外にするMarkdownブロックの判定
const NON_PARAGRAPH_BLOCK = /^(\s*[-*+]\s|\s*\d+[.)]\s|>|#|\||```)/

// 1段落の目安文字数。これを超える段落は句点で2〜3文ずつに分割する
const PARAGRAPH_SPLIT_THRESHOLD = 150

/** 長い段落を句点区切りで2〜3文ずつの段落に分割する */
function splitLongParagraph(paragraph: string): string[] {
  const sentences = paragraph.match(/[^。！？]+[。！？]+[」』）)]*|[^。！？]+$/g)
  if (!sentences || sentences.length <= 2) return [paragraph]

  const chunks: string[] = []
  let current: string[] = []
  for (const sentence of sentences) {
    current.push(sentence.trim())
    const length = current.join('').length
    if (current.length >= 3 || (current.length >= 2 && length >= 80)) {
      chunks.push(current.join(''))
      current = []
    }
  }
  if (current.length > 0) {
    // 1文だけ余った場合は直前の段落に連結し、極端に短い段落を作らない
    if (current.length === 1 && chunks.length > 0) {
      chunks[chunks.length - 1] += current[0]
    } else {
      chunks.push(current.join(''))
    }
  }
  return chunks
}

/**
 * AIが読みやすさのルールを守らなかった場合の保険として、セクション本文を整形する。
 * - 記事全体の見出し階層（## はシステム側で付与）を崩さないよう、本文中の見出しは ### に揃える
 * - 改行のない長い段落を句点で分割し、段落間に空行を入れる
 */
export function formatSectionBody(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n').trim()

  // コードブロックは中身（空行や # で始まるコメント行）を一切変更しないよう、先に切り出して別扱いにする
  const parts = normalized.split(/(```[\s\S]*?```)/g)
  const blocks = parts.flatMap((part) =>
    part.startsWith('```') ? [part] : part.replace(/^#{1,6}[ \t]+/gm, '### ').split(/\n{2,}/),
  )

  const formatted = blocks.flatMap((block) => {
    const trimmed = block.trim()
    if (trimmed === '') return []
    if (trimmed.startsWith('```')) return [trimmed]

    // 単一改行で区切られた行を「箇条書き等の連続行のまとまり」と「段落行」に分け、段落行はそれぞれ独立した段落にする
    // （見出しの直後に本文が続く・段落の直後に箇条書きが続く、といったAIの出力も空行で正しく区切る）
    const segments: string[] = []
    let structuredLines: string[] = []
    const flushStructured = () => {
      if (structuredLines.length > 0) {
        segments.push(structuredLines.join('\n'))
        structuredLines = []
      }
    }
    for (const line of trimmed.split('\n')) {
      const current = line.trimEnd()
      if (current.trim() === '') continue
      if (current.startsWith('### ')) {
        flushStructured()
        segments.push(current)
      } else if (NON_PARAGRAPH_BLOCK.test(current) || (structuredLines.length > 0 && /^\s{2,}/.test(current))) {
        // 箇条書き・引用・表の行（およびインデントされた継続行）はまとめて1ブロックとして保持する
        structuredLines.push(current)
      } else {
        flushStructured()
        const paragraph = current.trim()
        segments.push(...(paragraph.length > PARAGRAPH_SPLIT_THRESHOLD ? splitLongParagraph(paragraph) : [paragraph]))
      }
    }
    flushStructured()
    return segments
  })

  return formatted.join('\n\n')
}

function buildUserPrompt(scored: ScoredItem): string {
  const { item, score } = scored
  return `ソース: ${item.sourceName}\nタイトル: ${item.title}\nURL: ${item.url}\n公開日時: ${item.publishedAt}\n概要: ${item.summary || '(概要なし)'}\n重要度スコア: ${score.overallScore}（根拠: ${score.reasoning}）`
}

function sanitizeSlug(rawSlug: string): string {
  const slug = rawSlug
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'ai-news-draft'
}

async function resolveUniqueFilename(dateStr: string, slug: string, usedInThisRun: Set<string>): Promise<string> {
  let candidate = `${dateStr}-${slug}`
  let suffix = 2
  while (true) {
    const filename = `${candidate}.md`
    const alreadyUsed = usedInThisRun.has(filename)
    const existsOnDisk = await fs
      .access(path.join(ARTICLES_DIR, filename))
      .then(() => true)
      .catch(() => false)
    if (!alreadyUsed && !existsOnDisk) {
      usedInThisRun.add(filename)
      return filename
    }
    candidate = `${dateStr}-${slug}-${suffix}`
    suffix += 1
  }
}

function buildMarkdown(article: GeneratedArticle, frontmatter: z.infer<typeof articleFrontmatterSchema>, sourceUrl: string, sourceName: string): string {
  const tagsYaml = frontmatter.tags.map((tag) => `"${tag}"`).join(', ')
  const publishDateStr = frontmatter.publishDate.toISOString().slice(0, 10)

  return `---
title: "${frontmatter.title.replace(/"/g, '\\"')}"
description: "${frontmatter.description.replace(/"/g, '\\"')}"
publishDate: ${publishDateStr}
category: "${frontmatter.category}"
tags: [${tagsYaml}]
draft: false
author: "${frontmatter.author}"
---

*出典: [${sourceName}](${sourceUrl})*

## この記事のポイント

${article.keyPoints.map((point) => `- ${point.replace(/^[-*・]\s*/, '').trim()}`).join('\n')}

## ニュース概要

${formatSectionBody(article.sections.summary)}

## 何が変わったのか

${formatSectionBody(article.sections.whatChanged)}

## こんな使い方ができる

${formatSectionBody(article.sections.useCases)}

## KusaBase視点の考察

${formatSectionBody(article.sections.kusabasePerspective)}

## 今後の予測

${formatSectionBody(article.sections.forecast)}
`
}

export interface GenerateOutput {
  drafts: DraftManifestEntry[]
  errors: PipelineError[]
  validationFailedTitles: string[]
}

export async function generateDrafts(candidates: ScoredItem[]): Promise<GenerateOutput> {
  const errors: PipelineError[] = []
  const drafts: DraftManifestEntry[] = []
  const validationFailedTitles: string[] = []
  const usedFilenames = new Set<string>()
  const today = new Date().toISOString().slice(0, 10)

  await fs.mkdir(ARTICLES_DIR, { recursive: true })

  for (const scored of candidates) {
    try {
      // 箇条書き・改行の分だけ出力が長くなるため、JSONが途中で切れないよう上限を4096トークンにしている
      const generated = await requestJson<GeneratedArticle>(GENERATION_MODEL, SYSTEM_PROMPT, buildUserPrompt(scored), 4096)
      generatedArticleSchema.parse(generated)

      const frontmatter = articleFrontmatterSchema.parse({
        title: generated.title,
        description: generated.description,
        publishDate: today,
        category: generated.category,
        tags: generated.tags,
        draft: false,
        // マージした時点で公開扱いになるため、既存記事と同じ通常の著者名にする
        // （「要レビュー」等の内部向け注記はPR上でのみ扱い、公開ページには出さない）
        author: 'KusaBase AI Lab編集部',
      })

      const slug = sanitizeSlug(generated.slug)
      const filename = await resolveUniqueFilename(today, slug, usedFilenames)
      const markdown = buildMarkdown(generated, frontmatter, scored.item.url, scored.item.sourceName)

      await fs.writeFile(path.join(ARTICLES_DIR, filename), markdown, 'utf-8')

      drafts.push({
        filePath: `src/content/articles/${filename}`,
        title: frontmatter.title,
        slug,
        branch: `ai-news-draft/${slug}`,
        overallScore: scored.score.overallScore,
        sourceUrl: scored.item.url,
        sourceName: scored.item.sourceName,
      })
    } catch (error) {
      if (error instanceof z.ZodError) {
        validationFailedTitles.push(scored.item.title)
        errors.push({
          step: 'generate',
          sourceId: scored.item.sourceId,
          message: `[${scored.item.title}] 生成結果のバリデーション失敗（frontmatterまたは本文構造）:${error.message}`,
        })
      } else {
        errors.push({
          step: 'generate',
          sourceId: scored.item.sourceId,
          message: `[${scored.item.title}] ${(error as Error).message}`,
        })
      }
    }
  }

  return { drafts, errors, validationFailedTitles }
}
