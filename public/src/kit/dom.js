// Small DOM helpers shared by the kit components.
import { icons } from './icons.js';

export function el(tag, className = '', content = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content != null) node.append(content);
  return node;
}

let serial = 0;
export const uid = (prefix) => `vl3d-kit-${prefix}-${(serial += 1)}`;

export function icon(name) {
  const holder = el('span', 'vl3d-kit-icon-box');
  holder.innerHTML = icons[name] || '';
  return holder;
}

/** kit.button(label, { onClick, icon?, title?, primary?, quiet?, disabled?, iconOnly? }) */
export function button(label, options = {}) {
  const node = el('button', `vl3d-kit-btn${options.primary ? ' is-primary' : ''}${options.quiet ? ' is-quiet' : ''}${options.iconOnly ? ' is-icon' : ''}`);
  node.type = 'button';
  if (options.icon) node.append(icon(options.icon));
  if (options.iconOnly) node.setAttribute('aria-label', label); else node.append(el('span', '', label));
  if (options.title || options.iconOnly) node.title = options.title || label;
  node.disabled = options.disabled === true;
  if (options.onClick) node.addEventListener('click', options.onClick);
  return node;
}
