import React from 'react';
import ModalLayer from './ModalLayer.jsx';
import RulesPage from '../views/RulesPage.jsx';

// 复用 RulesPage 的交易日历和节前分档，确保与 RulesSection 完整页同源。
export default function RulesQuickDrawer({ onClose, onTabChange }) {
  const jump = path => {
    onClose();
    onTabChange(path);
  };
  return (
    <ModalLayer className="terminal-drawer" label="纪律速查" onClose={onClose}>
      <div className="modal-box">
        <div className="modal-hd">
          <h3>纪律速查</h3>
          <button type="button" className="modal-close" aria-label="关闭纪律速查" onClick={onClose}>×</button>
        </div>
        <div className="modal-bd">
          <RulesPage onTabChange={jump} />
        </div>
        <div className="modal-ft terminal-actions">
          <button type="button" onClick={() => jump('/rules')}>打开完整纪律手册</button>
        </div>
      </div>
    </ModalLayer>
  );
}
