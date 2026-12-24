/* ============================================================
   A股做T执行台 · Anime.js 动效中枢 (anim.js)
   通过 npm 安装的官方 Anime.js v4 驱动高质量金融终端动画
   ============================================================ */

import { animate, stagger } from 'animejs';

function prefersReducedMotion() {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * 1. 选项卡切换平滑入场动效
 */
export function animTabTransition(panelEl) {
  if (!panelEl) return;
  if (prefersReducedMotion()) {
    panelEl.style.opacity = '1';
    panelEl.style.transform = 'none';
    return;
  }
  try {
    animate(panelEl, {
      opacity: [0, 1],
      translateY: [6, 0],
      duration: 180,
      ease: 'outCubic'
    });
  } catch (_) {
    panelEl.style.opacity = '1';
    panelEl.style.transform = 'translateY(0)';
  }
}

/**
 * 2. 个股卡片级联瀑布入场
 */
export function animCardsStagger(containerSelector = '#pool') {
  const cards = document.querySelectorAll(`${containerSelector} .card`);
  if (!cards || !cards.length) return;
  if (prefersReducedMotion()) {
    cards.forEach(c => { c.style.opacity = '1'; c.style.transform = 'none'; });
    return;
  }

  try {
    animate(cards, {
      opacity: [0, 1],
      translateY: [10, 0],
      delay: stagger(32, { start: 30 }),
      duration: 240,
      ease: 'outQuad'
    });
  } catch (_) {
    cards.forEach(c => { c.style.opacity = '1'; c.style.transform = 'translateY(0)'; });
  }
}

/**
 * 3. 资产与市值数字平滑滚动跳动动效
 */
export function animCounter(el, startVal, endVal, prefix = '', duration = 450) {
  if (!el) return;
  const targetNum = Number(endVal) || 0;
  const startNum = Number(startVal) || 0;
  if (prefersReducedMotion()) {
    el.textContent = (prefix || '') + Math.round(targetNum).toLocaleString('zh-CN');
    return;
  }

  try {
    const state = { val: startNum };
    animate(state, {
      val: targetNum,
      duration,
      ease: 'outExpo',
      onUpdate: () => {
        el.textContent = (prefix || '') + Math.round(state.val).toLocaleString('zh-CN');
      }
    });
  } catch (_) {
    el.textContent = (prefix || '') + Math.round(targetNum).toLocaleString('zh-CN');
  }
}

/**
 * 4. 价格变动微脉冲动效
 */
export function animPricePulse(el, isUp = true) {
  if (!el || prefersReducedMotion()) return;
  const cls = isUp ? 'anim-flash-up' : 'anim-flash-dn';
  el.classList.remove('anim-flash-up', 'anim-flash-dn');
  void el.offsetWidth;
  el.classList.add(cls);
  setTimeout(() => el.classList.remove(cls), 900);

  try {
    animate(el, {
      scale: [1, 1.04, 1],
      duration: 180,
      ease: 'outQuad'
    });
  } catch (_) {}
}

/**
 * 5. 尾盘雷达卡片发光呼吸动效
 */
export function animRadarGlow(target) {
  if (!target) return;
  const els = typeof target === 'string'
    ? document.querySelectorAll(target)
    : (target.nodeType ? [target] : target);
  if (!els || !els.forEach) return;
  els.forEach(el => {
    if (el && el.classList) el.classList.add('live-pulse');
  });
}
