import {
  customDuplicateSkill,
  customImportSkill,
  customReadSkill,
  customSaveSkill,
} from "@/lib/api"
import { setFrontMatterName } from "@/lib/skill-frontmatter"
import type { CustomSkillItem } from "@/lib/types"

/** 从哪复制：中央目录里的（自己做的、内置的）按 id，别处的按路径 */
export type CopySource = { id: string } | { path: string }

/** 复制到中央目录。开头的 `name:` 换成新名字，不然两个技能同名分不清 */
export async function copySkill(
  source: CopySource,
  newId: string
): Promise<CustomSkillItem> {
  const item =
    "id" in source
      ? await customDuplicateSkill({ sourceId: source.id, newId })
      : await customImportSkill({ sourcePath: source.path, id: newId })
  try {
    const content = await customReadSkill(item.id)
    const renamed = setFrontMatterName(content, item.id)
    if (renamed !== content) {
      await customSaveSkill({ id: item.id, content: renamed, opened: content })
    }
  } catch (err) {
    // 已经复制好了，只是名字没换过来
    console.warn("[copySkill] rename failed:", err)
  }
  return item
}
