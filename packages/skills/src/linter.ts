import type { Skill } from './skill.ts';
import type { Diagnostic } from './types.ts';

const MAX_BODY_LINES = 500;
const FILE_REFERENCE = /(?:^|[\s(`'"])((?:scripts|references|assets)\/[A-Za-z0-9._/-]+)/g;

/**
 * Advisory checks on a loaded skill: things that make a skill harder for a model to use well. All
 * findings are warnings; a skill that loaded is usable.
 */
export class SkillLinter {
  lint(skill: Skill): Diagnostic[] {
    const out: Diagnostic[] = [];
    const path = skill.dir === '' ? skill.entry : `${skill.dir}/${skill.entry}`;
    const warn = (code: string, message: string): void => {
      out.push({ level: 'warning', code, message, path });
    };
    const description = skill.description;
    if (description.length < 40)
      warn(
        'short_description',
        'The description is short; say what the skill does and when to use it.',
      );
    if (!/\bwhen\b|\buse (?:it|this)\b|\bfor\b/i.test(description)) {
      warn('no_trigger', 'The description does not say when to use the skill.');
    }
    const body = skill.body();
    const lines = body.split('\n').length;
    if (lines > MAX_BODY_LINES)
      warn('long_body', `The instructions are ${lines} lines; move detail into references/ files.`);
    const files = skill.files;
    for (const match of body.matchAll(FILE_REFERENCE)) {
      const referenced = match[1]!.replace(/[.,;:)]+$/, '');
      if (!files.has(referenced))
        warn(
          'missing_file',
          `The instructions mention ${referenced}, which the skill does not contain.`,
        );
    }
    return out;
  }
}
