"use client"

import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"

import { parseYamlFrontMatter } from "@/lib/skill-frontmatter"
import { cn } from "@/lib/utils"

/** SKILL.md 渲染以后的正文 */
export function SkillMarkdown({ children }: { children: string }) {
  return (
    <div
      className={cn(
        "overflow-auto rounded-md bg-muted/10 p-3 text-sm leading-6",
        "[&_h1]:mb-3 [&_h1]:text-xl [&_h1]:font-semibold",
        "[&_h2]:mb-2 [&_h2]:mt-5 [&_h2]:text-lg [&_h2]:font-semibold",
        "[&_h3]:mb-2 [&_h3]:mt-4 [&_h3]:text-base [&_h3]:font-semibold",
        "[&_li]:mb-1 [&_p]:mb-3",
        "[&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5",
        "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-xs",
        "[&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-muted [&_pre]:p-3"
      )}
    >
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{children}</ReactMarkdown>
    </div>
  )
}

/** 开头的 YAML 列成表，下面是正文；空的部分不画 */
export function SkillPreview({ content }: { content: string }) {
  const { frontMatterRaw, fields, body } = parseYamlFrontMatter(content)
  return (
    <div className="space-y-3">
      {frontMatterRaw &&
        (fields.length > 0 ? (
          <dl className="grid gap-1.5 rounded-md border bg-muted/10 p-3">
            {fields.map((field, index) => (
              <div
                key={`${field.key}:${index}`}
                className="grid grid-cols-[6.25rem_1fr] items-start gap-2 font-mono text-xs"
              >
                <dt className="truncate text-muted-foreground">{field.key}</dt>
                <dd className="break-words">{field.value}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <pre className="whitespace-pre-wrap break-words rounded-md border bg-muted/10 p-3 font-mono text-xs text-muted-foreground">
            {frontMatterRaw}
          </pre>
        ))}
      {body.trim() && <SkillMarkdown>{body}</SkillMarkdown>}
    </div>
  )
}
