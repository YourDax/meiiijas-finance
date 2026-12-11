// Оформление хранится на устройстве отдельно от данных бюджета.
import { store, tgw } from './state.js';

const system = { id: 'system', name: 'Как в Telegram' };
const themes = [
  { id: 'new-year', name: 'Новогодняя', motifs: ['🎄', '❄️', '🎁'] },
  { id: 'pick-me', name: 'Пикми', motifs: ['🎀', '🫧', '💗'] },
  { id: 'aurora', name: 'Северное сияние', motifs: ['🌙', '✨', '🌌'] },
  { id: 'ocean', name: 'Океан', motifs: ['🐚', '🪼', '🫧'] },
  { id: 'matcha', name: 'Матча-сад', motifs: ['🍵', '🍃', '🌿'] },
  { id: 'coffee', name: 'Кофейня', motifs: ['☕', '🥐', '🤎'] },
  { id: 'sunset', name: 'Закат в пустыне', motifs: ['🌵', '☀️', '🏜️'] },
  { id: 'sakura', name: 'Сакура', motifs: ['🌸', '🍃', '🏮'] },
  { id: 'noir', name: 'Арт-деко', motifs: ['✦', '♢', '✧'] },
  { id: 'neon', name: 'Неоновый город', motifs: ['🌃', '⚡', '💿'] },
];

const key = 'budget:theme';
let selected = themes.find(({ id }) => id === store.get(key)) ?? system;

export const currentTheme = () => selected;

export function applyTheme() {
  const root = document.documentElement;
  root.dataset.theme = tgw?.colorScheme ?? '';
  if (selected === system) delete root.dataset.palette;
  else root.dataset.palette = selected.id;

  const colors = getComputedStyle(root);
  const page = colors.getPropertyValue('--page').trim();
  const surface = colors.getPropertyValue('--bg').trim();
  for (const [method, color] of [['setHeaderColor', page], ['setBackgroundColor', page], ['setBottomBarColor', surface]]) {
    try { tgw?.[method]?.(color); } catch { /* В старых клиентах поддержка зависит от метода. */ }
  }
}

export function selectTheme(id) {
  const choice = [system, ...themes].find((theme) => theme.id === id);
  if (!choice) return false;
  selected = choice;
  store.set(key, id);
  updateScene();
  applyTheme();
  return true;
}

function updateScene() {
  const scene = document.getElementById('theme-scene');
  scene.hidden = selected === system;
  scene.replaceChildren(...(selected.motifs ?? []).map((motif) => {
    const stamp = document.createElement('span');
    stamp.textContent = motif;
    return stamp;
  }));
}

updateScene();

export function themeOptions() {
  const option = ({ id, name, motifs }) => `
    <button class="theme-option" data-act="select-theme" data-theme="${id}" type="button" aria-pressed="${selected.id === id}">
      ${motifs ? `<span class="theme-preview" data-palette="${id}" aria-hidden="true">
        <span class="theme-preview-motif">${motifs[0]}</span>
        <span class="theme-preview-detail">${motifs[1]}</span>
      </span>` : '<span aria-hidden="true">◐</span>'}
      <span class="theme-option-label">${name}<span class="theme-check" aria-hidden="true">✓</span></span>
    </button>`;
  return `<div class="theme-picker" role="group" aria-label="Оформление">
    ${option(system)}
    <div class="theme-grid">${themes.map(option).join('')}</div>
    <div class="theme-picker-footer"><button type="button" class="ghost block" data-act="close">Готово</button></div>
  </div>`;
}
