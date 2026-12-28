import React, { useLayoutEffect, useRef } from 'react';

// 原生模态层负责焦点限制、关闭后焦点归还和嵌套弹窗的 Escape 顺序。
export default function ModalLayer({ label, onClose, children, className = '' }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);
  return (
    <dialog ref={ref} className={`modal-mask terminal-layer ${className}`} aria-label={label}
      onCancel={e => { e.preventDefault(); onClose(); }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      {children}
    </dialog>
  );
}
