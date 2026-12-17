import type { ClarificationQuestion } from './session.js';

/**
 * MCP form elicitations, as Clarification questions and back.
 *
 * An Elicitation is an MCP server asking the Operator to fill in a form: a message and
 * a flat JSON Schema of fields. That is an open standard rather than any one agent's
 * format — Claude Code hands its hook the schema verbatim, and Codex hands its rich
 * clients the same thing — so the translation lives here, once, beside the
 * vocabulary it translates into.
 *
 * Every field becomes one question, in property order, and the Operator's answer comes
 * back as the Clarification answer shape: labels (or typed text) per question. Only
 * this module knows how to turn those strings back into the typed values the server
 * asked for.
 *
 * The MCP spec restricts a form to a flat object of primitives — strings, numbers,
 * integers, booleans, enums and arrays of enums. Anything else is refused with `null`,
 * so the caller can leave the form to the agent's own dialog rather than render half
 * of it.
 */

export interface McpFormSchema {
  type?: string;
  properties?: Record<string, unknown>;
  required?: string[];
}

type FieldKind = 'boolean' | 'choice' | 'multi' | 'text' | 'number' | 'integer';

interface Field {
  key: string;
  kind: FieldKind;
  required: boolean;
  /** Display labels and the value each stands for, for the choice kinds. */
  choices: Array<{ label: string; value: unknown }>;
}

/** The labels a boolean field is offered as, in this order. */
const YES = 'Yes';
const NO = 'No';

/**
 * The questions to ask for a form, or null when it has a field the MCP form spec does
 * not allow and so cannot be answered faithfully here.
 *
 * A form with no fields at all is a confirmation, and becomes one question with one
 * option: accepting it is the whole answer.
 */
export function formQuestions(schema: unknown): ClarificationQuestion[] | null {
  const fields = formFields(schema);
  if (fields === null) return null;
  if (fields.length === 0) {
    return [{ question: 'Accept?', header: 'Confirm', options: [{ label: 'Accept', description: null }], multiSelect: false, required: true }];
  }
  const properties = (schema as McpFormSchema).properties ?? {};
  return fields.map((field) => {
    const property = properties[field.key] as Record<string, unknown>;
    const title = str(property.title) ?? field.key;
    const question: ClarificationQuestion = {
      question: str(property.description) ?? title,
      header: title,
      options: field.choices.map((choice) => ({ label: choice.label, description: null })),
      multiSelect: field.kind === 'multi',
      required: field.required,
    };
    if (field.kind === 'text' || field.kind === 'number' || field.kind === 'integer') {
      question.freeText = field.kind === 'text' ? describeText(property) : field.kind === 'integer' ? 'a whole number' : 'a number';
    }
    return question;
  });
}

/**
 * The typed `content` for an accepted form, built from the Operator's answers.
 *
 * `complete` is false when a required field has no usable answer — left blank, or text
 * that is not a number where a number was asked for. The caller must not accept a form
 * like that: the server would receive something that fails its own schema.
 */
export function formContent(
  schema: unknown,
  answers: readonly (readonly string[])[],
): { content: Record<string, unknown>; complete: boolean; problems: string[] } {
  const fields = formFields(schema) ?? [];
  const content: Record<string, unknown> = {};
  const problems: string[] = [];
  fields.forEach((field, index) => {
    const given = (answers[index] ?? []).map((answer) => answer.trim()).filter((answer) => answer !== '');
    if (given.length === 0) {
      if (field.required) problems.push(`${field.key} is required`);
      return;
    }
    const value = coerce(field, given);
    if (value === undefined) {
      problems.push(`${field.key}: "${given.join(', ')}" is not ${expected(field)}`);
      return;
    }
    content[field.key] = value;
  });
  return { content, complete: problems.length === 0, problems };
}

/** Whether a form has any field that must be answered. */
export function formHasRequired(schema: unknown): boolean {
  return (formFields(schema) ?? []).some((field) => field.required);
}

function formFields(schema: unknown): Field[] | null {
  if (!isRecord(schema)) return null;
  if (schema.type !== undefined && schema.type !== 'object') return null;
  const properties = schema.properties ?? {};
  if (!isRecord(properties)) return null;
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((key) => typeof key === 'string') : []);
  const fields: Field[] = [];
  for (const [key, property] of Object.entries(properties)) {
    if (!isRecord(property)) return null;
    const field = fieldOf(key, property, required.has(key));
    if (field === null) return null;
    fields.push(field);
  }
  return fields;
}

function fieldOf(key: string, property: Record<string, unknown>, required: boolean): Field | null {
  const choices = choicesOf(property);
  if (choices !== null) return { key, kind: 'choice', required, choices };
  switch (property.type) {
    case 'boolean':
      return { key, kind: 'boolean', required, choices: [{ label: YES, value: true }, { label: NO, value: false }] };
    case 'string':
      return { key, kind: 'text', required, choices: [] };
    case 'number':
      return { key, kind: 'number', required, choices: [] };
    case 'integer':
      return { key, kind: 'integer', required, choices: [] };
    case 'array': {
      const items = isRecord(property.items) ? choicesOf(property.items) : null;
      return items === null ? null : { key, kind: 'multi', required, choices: items };
    }
    default:
      return null;
  }
}

/**
 * The options of an enum field, in any of the three spellings the MCP spec has had:
 * `enum` with optional parallel `enumNames`, `oneOf` of `{const, title}`, and the same
 * under `anyOf` for arrays.
 */
function choicesOf(property: Record<string, unknown>): Array<{ label: string; value: unknown }> | null {
  if (Array.isArray(property.enum)) {
    const names = Array.isArray(property.enumNames) ? property.enumNames : [];
    return property.enum.map((value, index) => ({ label: str(names[index]) ?? String(value), value }));
  }
  const alternatives = Array.isArray(property.oneOf) ? property.oneOf : Array.isArray(property.anyOf) ? property.anyOf : null;
  if (alternatives && alternatives.every((entry) => isRecord(entry) && 'const' in entry)) {
    return alternatives.map((entry) => {
      const record = entry as Record<string, unknown>;
      return { label: str(record.title) ?? String(record.const), value: record.const };
    });
  }
  return null;
}

function coerce(field: Field, given: string[]): unknown {
  switch (field.kind) {
    case 'text':
      return given.join(' ');
    case 'number': {
      const value = Number(given[0]);
      return given.length === 1 && Number.isFinite(value) ? value : undefined;
    }
    case 'integer': {
      const value = Number(given[0]);
      return given.length === 1 && Number.isInteger(value) ? value : undefined;
    }
    case 'boolean': {
      const said = given[0]!.toLowerCase();
      if (said === YES.toLowerCase() || said === 'true') return true;
      if (said === NO.toLowerCase() || said === 'false') return false;
      return undefined;
    }
    case 'choice': {
      if (given.length !== 1) return undefined;
      return pick(field, given[0]!);
    }
    case 'multi': {
      const values = given.map((answer) => pick(field, answer));
      return values.every((value) => value !== undefined) ? values : undefined;
    }
  }
}

/** A choice by its label, or by its underlying value typed out; case-insensitive. */
function pick(field: Field, answer: string): unknown {
  const said = answer.toLowerCase();
  const match =
    field.choices.find((choice) => choice.label.toLowerCase() === said) ??
    field.choices.find((choice) => String(choice.value).toLowerCase() === said);
  return match?.value;
}

function expected(field: Field): string {
  switch (field.kind) {
    case 'number':
      return 'a number';
    case 'integer':
      return 'a whole number';
    case 'boolean':
      return 'yes or no';
    case 'choice':
    case 'multi':
    case 'text':
    default:
      return `one of ${field.choices.map((choice) => choice.label).join(', ')}`;
  }
}

function describeText(property: Record<string, unknown>): string {
  const format = str(property.format);
  return format ? `text (${format})` : 'text';
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
