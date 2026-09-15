import { loadOrgPolicy, saveOrgPolicy, type OrgCategory } from './org-policy';

const rules = document.querySelector<HTMLDivElement>('#rules')!;
const template = document.querySelector<HTMLTemplateElement>('#rule-template')!;
const status = document.querySelector<HTMLSpanElement>('#status')!;
const builtIns = new Set(['coordinates', 'images']);

function addRule(category?: OrgCategory) {
  const node = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
  const set = (name: string, value: string) => {
    const input = node.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-field="${name}"]`)!;
    input.value = value;
  };
  if (category) {
    node.dataset.id = category.id;
    set('name', category.name); set('severity', category.severity);
    set('type', category.matcher.type); set('pattern', category.matcher.pattern);
  }
  node.querySelector('.remove')!.addEventListener('click', () => node.remove());
  rules.append(node);
}

document.querySelector('#add')!.addEventListener('click', () => addRule());
document.querySelector('#save')!.addEventListener('click', async () => {
  const categories = [...rules.querySelectorAll<HTMLElement>('.rule')].map((node, index) => {
    const value = (name: string) => node.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-field="${name}"]`)!.value.trim();
    const name = value('name');
    return {
      id: node.dataset.id || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || `category-${index + 1}`,
      name, severity: value('severity'), matcher: { type: value('type'), pattern: value('pattern'), flags: 'i' },
    };
  });
  try {
    const saved = await saveOrgPolicy({ version: 1, categories });
    status.textContent = `Saved ${saved.categories.length - 2} custom categor${saved.categories.length === 3 ? 'y' : 'ies'}.`;
  } catch { status.textContent = 'Policy could not be saved. Check the matcher patterns.'; }
});

void loadOrgPolicy().then(policy => {
  for (const category of policy.categories) if (!builtIns.has(category.id)) addRule(category);
  if (!rules.children.length) addRule();
});
