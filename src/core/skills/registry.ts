import * as fs from "node:fs";
import * as path from "node:path";
import type { TrackRole } from "../music/theory.js";
import { assertPathInside, writeFileAtomic } from "../security.js";

import skillCore from "../../skills/_core.md";
import skillAudioArtDirection from "../../skills/_audio-art-direction.md";
import skillDrums from "../../skills/drums.md";
import skillHipHop from "../../skills/hiphop.md";
import skillHouse from "../../skills/house.md";
import skillReggaeton from "../../skills/reggaeton.md";
import skillMelody from "../../skills/melody.md";
import skillBass from "../../skills/bass.md";
import skillSoundDesign from "../../skills/sound-design.md";
import skillTechno from "../../skills/techno.md";
import skillRb from "../../skills/rb.md";
import skillAfroswing from "../../skills/afroswing.md";
import skillDnb from "../../skills/dnb.md";

export interface SkillPack {
  id: string;
  content: string;
  keywords: RegExp;
  source: "builtin" | "custom";
}

const BUILTIN_SKILLS: SkillPack[] = [
  {
    id: "drums",
    content: skillDrums,
    keywords: /drum|beat|kick|snare|hat|hi-?hat|percussion|groove|fill|808|clap/i,
    source: "builtin",
  },
  {
    id: "hiphop",
    content: skillHipHop,
    keywords: /hip.?hop|boom.?bap|trap|lo.?fi|lofi|rap|drill|j.?dilla|mpc/i,
    source: "builtin",
  },
  {
    id: "house",
    content: skillHouse,
    keywords: /house|four.?on.?the.?floor|deep house|tech house|edm|dance|club|rave/i,
    source: "builtin",
  },
  {
    id: "techno",
    content: skillTechno,
    keywords: /\btechno\b/i,
    source: "builtin",
  },
  {
    id: "rb",
    content: skillRb,
    keywords: /\br\s*(?:&|and|n)\s*b\b|\brhythm and blues\b/i,
    source: "builtin",
  },
  {
    id: "afroswing",
    content: skillAfroswing,
    keywords: /\bafro[-\s]?swing\b/i,
    source: "builtin",
  },
  {
    id: "dnb",
    content: skillDnb,
    keywords: /\bd\s*(?:&|n)\s*b\b|\bdrum\s*(?:&|and|n)\s*bass\b|\bjungle\b/i,
    source: "builtin",
  },
  {
    id: "reggaeton",
    content: skillReggaeton,
    keywords: /reggaeton|dembow|perreo|urbano|latin.?urban|rkt|bad.?bunny|j.?balvin|maluma|latin.?trap|latino/i,
    source: "builtin",
  },
  {
    id: "melody",
    content: skillMelody,
    keywords: /melod|lead|hook|topline|riff|chord|harmon|progression|counter|arp/i,
    source: "builtin",
  },
  {
    id: "bass",
    content: skillBass,
    keywords: /bass|808|sub|low.?end|bassline/i,
    source: "builtin",
  },
  {
    id: "sound-design",
    content: skillSoundDesign,
    keywords: /warm|bright|dark|dusty|gritty|punch|airy|pad|pluck|smooth|glassy|metallic|bell|sub|lead|synth|sound.?design|wavetable|operator|simpler|filter|cutoff|reverb|delay|attack|decay|sustain|release|envelope|lfo|resonan|saturat|compress/i,
    source: "builtin",
  },
];

export class SkillRegistry {
  readonly customDir: string;

  constructor(storageDir?: string) {
    this.customDir = path.join(storageDir ?? path.join(process.cwd(), ".cadence"), "skills");
  }

  listCustom(): SkillPack[] {
    if (!fs.existsSync(this.customDir)) return [];
    const out: SkillPack[] = [];
    for (const file of fs.readdirSync(this.customDir)) {
      if (!file.endsWith(".md")) continue;
      const safePath = assertPathInside(this.customDir, file);
      const content = fs.readFileSync(safePath, "utf8");
      const id = file.replace(/\.md$/, "");
      // Extract optional `keywords: word1, word2` header line or fall back to id
      const kwMatch = content.match(/^keywords:\s*(.+)$/im);
      const kwSource = kwMatch
        ? kwMatch[1]!.split(",").map((s) => s.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).filter(Boolean).join("|")
        : id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out.push({
        id: `custom:${id}`,
        content,
        keywords: new RegExp(kwSource || id, "i"),
        source: "custom",
      });
    }
    return out;
  }

  installCustomSkill(slug: string, markdownContent: string): string {
    const clean = slug.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "-");
    if (!clean) throw new Error("Skill slug must contain alphanumeric characters");
    const target = assertPathInside(this.customDir, `${clean}.md`);
    writeFileAtomic(target, markdownContent, 0o600);
    return target;
  }

  listAll(): SkillPack[] {
    return [...BUILTIN_SKILLS, ...this.listCustom()];
  }

  select(opts: { role: TrackRole; prompt: string }): string {
    const chosen = new Set<string>();
    if (opts.role === "drums") chosen.add("drums");
    if (opts.role === "bass") chosen.add("bass");
    if (opts.role === "melody" || opts.role === "chords") chosen.add("melody");

    const all = this.listAll();
    for (const skill of all) {
      if (skill.keywords.test(opts.prompt)) {
        chosen.add(skill.id);
      }
    }

    const parts = [skillCore, skillAudioArtDirection];
    for (const skill of all) {
      if (chosen.has(skill.id)) {
        parts.push(skill.content);
      }
    }

    return parts.join("\n\n───────────────────────────────────────────\n\n");
  }
}
