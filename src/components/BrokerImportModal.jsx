'use client';

import ModalLayer from './ModalLayer.jsx';
import React, { useState, useMemo, useRef } from 'react';
import { f2, money, toastOk, toastWarn } from '../services/utils.js';
import {
  decodeBrokerFileBuffer,
  parseBrokerPositions,
  parseBrokerTrades,
} from '../services/brokerImport.js';

export default function BrokerImportModal({
  open = false,
  defaultTab = 'positions',
  pool = [],
  tradeLogs = [],
  onClose,
  onApplyPositions,
  onApplyTrades,
}) {
  const [tab, setTab] = useState(defaultTab || 'positions');
  const [rawText, setRawText] = useState('');
  const [zeroMissingHoldings, setZeroMissingHoldings] = useState(false);
  const [applyDetectedCash, setApplyDetectedCash] = useState(true);
  const [pairSameDayT, setPairSameDayT] = useState(true);
  const [fileName, setFileName] = useState('');
  const fileRef = useRef(null);

  React.useEffect(() => {
    if (open) {
      setTab(defaultTab || 'positions');
    }
  }, [open, defaultTab]);

  const posPreview = useMemo(() => {
    if (!open || tab !== 'positions' || !rawText.trim()) return null;
    return parseBrokerPositions(rawText, pool);
  }, [open, tab, rawText, pool]);

  const tradePreview = useMemo(() => {
    if (!open || tab !== 'trades' || !rawText.trim()) return null;
    return parseBrokerTrades(rawText, tradeLogs, { pairSameDayT });
  }, [open, tab, rawText, tradeLogs, pairSameDayT]);

  if (!open) return null;

  const handleFileChange = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      const text = decodeBrokerFileBuffer(buf);
      setRawText(text);
      setFileName(file.name);
      toastOk(`已读取 ${file.name}（自动识别 UTF-8 / GBK 编码）`);
    } catch (err) {
      toastWarn('读取文件失败：' + (err?.message || '请改用直接复制粘贴'));
    }
  };

  const handleConfirmPositions = () => {
    if (!posPreview || !posPreview.items.length) {
      toastWarn('当前没有可导入的有效持仓数据');
      return;
    }
    if (onApplyPositions) {
      onApplyPositions({
        items: posPreview.items,
        zeroMissingHoldings,
        syncCashValue: applyDetectedCash && posPreview.detectedCash !== null ? posPreview.detectedCash : null,
      });
    }
    setRawText('');
    setFileName('');
    onClose?.();
  };

  const handleConfirmTrades = () => {
    if (!tradePreview) return;
    const toImport = tradePreview.records.filter((r) => !r.isDuplicate);
    if (!toImport.length) {
      toastWarn('所有记录均已存在于台账中（已自动防重）');
      return;
    }
    if (onApplyTrades) {
      if (onApplyTrades(toImport) === false) return;
    }
    setRawText('');
    setFileName('');
    onClose?.();
  };

  const estimated = tradePreview?.records.some(r => r.feeEstimated && !r.isDuplicate);
  const partial = tradePreview?.records.some(r => r.partialMatch);
  const posPlaceholder =
    '直接从同花顺 / 东方财富 / 华泰 / 通达信「资金股份/持仓」复制粘贴，或点上方导入 CSV/TXT。\n示例：\n证券代码\t证券名称\t股票余额\t可用余额\t成本价\t当前价\n600519\t贵州茅台\t200\t200\t1510.50\t1548.00';
  const tradePlaceholder =
    '直接从券商「当日成交 / 历史交割单」复制粘贴或导入 CSV/TXT（自动识别 GBK 编码 + 自动去重 + 自动配对同日正T/倒T）。\n示例：\n成交日期\t成交时间\t证券代码\t证券名称\t操作\t成交均价\t成交数量\t手续费\n2026-12-01\t09:42:10\t600519\t贵州茅台\t证券买入\t1510.00\t100\t5.15';

  return (
    <ModalLayer label="券商持仓与交割单导入" onClose={onClose}>
      <div
        className="modal-box"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: '780px', width: '94vw', maxHeight: '88vh', display: 'flex', flexDirection: 'column' }}
      >
        <div className="modal-hd">
          <h3>📑 券商持仓 / 交割单一键对账导入</h3>
          <button type="button" className="modal-close" aria-label="关闭券商持仓与交割单导入" onClick={onClose}>×</button>
        </div>

        <div className="modal-bd" style={{ overflowY: 'auto', flex: 1 }}>
          {/* 顶部模式切换 */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', marginBottom: '12px' }}>
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                type="button"
                className={`mini ${tab === 'positions' ? 'primary' : ''}`}
                style={{ marginLeft: 0, padding: '6px 12px', fontWeight: 700 }}
                onClick={() => setTab('positions')}
              >
                📋 券商持仓对齐底仓
              </button>
              <button
                type="button"
                className={`mini ${tab === 'trades' ? 'primary' : ''}`}
                style={{ marginLeft: 0, padding: '6px 12px', fontWeight: 700 }}
                onClick={() => setTab('trades')}
              >
                📥 交割单批量导入台账
              </button>
            </div>

            <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <input
                ref={fileRef}
                type="file"
                accept=".csv,.tsv,.txt,text/csv,text/plain"
                style={{ display: 'none' }}
                onChange={handleFileChange}
              />
              <button
                type="button"
                className="mini"
                style={{ marginLeft: 0 }}
                onClick={() => fileRef.current?.click()}
              >
                📂 选择 CSV / TXT 文件
              </button>
              {rawText && (
                <button
                  type="button"
                  className="mini"
                  style={{ marginLeft: 0 }}
                  onClick={() => { setRawText(''); setFileName(''); }}
                >
                  清空
                </button>
              )}
            </div>
          </div>

          {fileName && (
            <div style={{ fontSize: '11.5px', color: 'var(--sub)', marginBottom: '6px' }}>
              已载入文件：<b>{fileName}</b>
            </div>
          )}

          <textarea
            aria-label={tab === 'positions' ? '粘贴券商持仓' : '粘贴券商交割单'}
            value={rawText}
            onChange={(e) => setRawText(e.target.value)}
            placeholder={tab === 'positions' ? posPlaceholder : tradePlaceholder}
            rows={6}
            style={{
              width: '100%',
              padding: '10px',
              borderRadius: '8px',
              border: '1px solid var(--line)',
              background: 'var(--bg)',
              color: 'var(--text)',
              fontFamily: 'ui-monospace, Consolas, monospace',
              fontSize: '12px',
              lineHeight: 1.5,
              resize: 'vertical',
            }}
          />

          {/* 持仓预览区 */}
          {tab === 'positions' && posPreview && (
            <div style={{ marginTop: '12px' }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', alignItems: 'center', marginBottom: '8px', fontSize: '12px' }}>
                <span>
                  识别有效持仓 <b>{posPreview.items.length}</b> 只（新增{' '}
                  <b style={{ color: 'var(--accent)' }}>{posPreview.items.filter((x) => x.status === 'add').length}</b> ·
                  更新 <b style={{ color: 'var(--warn)' }}>{posPreview.items.filter((x) => x.status === 'update').length}</b> ·
                  一致 {posPreview.items.filter((x) => x.status === 'unchanged').length}）
                </span>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer', color: 'var(--sub)' }}>
                  <input
                    type="checkbox"
                    checked={zeroMissingHoldings}
                    onChange={(e) => setZeroMissingHoldings(e.target.checked)}
                  />
                  将未在本次清单中的旧持仓股数归零（仍保留在自选）
                </label>
                {posPreview.detectedCash !== null && (
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer', color: 'var(--accent)', fontWeight: 700 }}>
                    <input
                      type="checkbox"
                      checked={applyDetectedCash}
                      onChange={(e) => setApplyDetectedCash(e.target.checked)}
                    />
                    同步识别到的可用资金 ¥{money(posPreview.detectedCash)}
                  </label>
                )}
              </div>

              {posPreview.warnings.length > 0 && (
                <div style={{ padding: '7px 10px', marginBottom: '8px', borderRadius: '6px', background: 'var(--warn-bg)', color: 'var(--warn-d)', fontSize: '11.5px' }}>
                  {posPreview.warnings.slice(0, 3).join('；')}
                </div>
              )}

              {posPreview.items.length > 0 && (
                <div className="tbl-scroll" style={{ maxHeight: '220px', border: '1px solid var(--line)', borderRadius: '8px' }}>
                  <table>
                    <thead>
                      <tr>
                        <th>代码</th>
                        <th>名称</th>
                        <th style={{ textAlign: 'right' }}>原持仓 → 券商持仓</th>
                        <th style={{ textAlign: 'right' }}>原成本 → 券商成本</th>
                        <th>动作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {posPreview.items.map((it) => (
                        <tr key={it.code}>
                          <td className="num-mono">{it.code}</td>
                          <td><b>{it.name}</b></td>
                          <td className="num-mono" style={{ textAlign: 'right' }}>
                            {it.oldShares} → <b>{it.shares}</b>
                          </td>
                          <td className="num-mono" style={{ textAlign: 'right' }}>
                            ¥{f2(it.oldCost)} → <b>¥{f2(it.cost)}</b>
                          </td>
                          <td>
                            <span style={{
                              fontSize: '11px',
                              fontWeight: 700,
                              padding: '1px 6px',
                              borderRadius: '4px',
                              background: it.status === 'add' ? 'var(--info-bg)' : it.status === 'update' ? 'var(--warn-bg)' : 'var(--surface2)',
                              color: it.status === 'add' ? 'var(--info-d)' : it.status === 'update' ? 'var(--warn-d)' : 'var(--mute)',
                            }}>
                              {it.status === 'add' ? '加入并建仓' : it.status === 'update' ? '校准底仓' : '已一致'}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* 交割单预览区 */}
          {tab === 'trades' && tradePreview && (
            <div style={{ marginTop: '12px' }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', alignItems: 'center', marginBottom: '8px', fontSize: '12px' }}>
                <span>
                  纯新增 <b>{tradePreview.newCount}</b> 笔 · 核销升级手工流水 <b>{tradePreview.upgradeCount}</b> 笔
                  {estimated ? '（含估算费）' : '（回填真实手续费）'} · 跳过已导入重复 {tradePreview.skippedDuplicates} 笔
                  {tradePreview.ignoredNonTrades > 0 ? ` · 过滤非交易流水 ${tradePreview.ignoredNonTrades} 行` : ''}
                </span>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', cursor: 'pointer', color: 'var(--sub)' }}>
                  <input
                    type="checkbox"
                    checked={pairSameDayT}
                    onChange={(e) => setPairSameDayT(e.target.checked)}
                  />
                  同日同股买卖自动配对为「正T / 倒T」闭环流水
                </label>
              </div>

              {estimated && <p role="alert" style={{ color: 'var(--warn)' }}>部分成交缺少真实手续费，估算费不能用于合格对账。建议先补齐费用再导入。</p>}
              {partial && <p role="alert" style={{ color: 'var(--warn)' }}>仅匹配一条手工腿，请取消自动配对后逐笔核销，避免重复记账。</p>}
              {tradePreview.warnings.length > 0 && (
                <div style={{ padding: '7px 10px', marginBottom: '8px', borderRadius: '6px', background: 'var(--warn-bg)', color: 'var(--warn-d)', fontSize: '11.5px' }}>
                  {tradePreview.warnings.slice(0, 3).join('；')}
                </div>
              )}

              {tradePreview.records.length > 0 && (
                <div className="tbl-scroll" style={{ maxHeight: '220px', border: '1px solid var(--line)', borderRadius: '8px' }}>
                  <table>
                    <thead>
                      <tr>
                        <th>日期时间</th>
                        <th>标的</th>
                        <th>方向</th>
                        <th style={{ textAlign: 'right' }}>买/卖价</th>
                        <th style={{ textAlign: 'right' }}>股数</th>
                        <th style={{ textAlign: 'right' }}>规费</th>
                        <th style={{ textAlign: 'right' }}>净额</th>
                        <th>状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {tradePreview.records.map((r, idx) => (
                        <tr key={`${r.fingerprint}_${idx}`} style={{ opacity: r.isDuplicate ? 0.5 : 1 }}>
                          <td className="num-mono">{r.date} {r.time}</td>
                          <td><b>{r.name}</b> ({r.code})</td>
                          <td>{r.dir}</td>
                          <td className="num-mono" style={{ textAlign: 'right' }}>
                            {r.buy > 0 ? f2(r.buy) : '—'} / {r.sell > 0 ? f2(r.sell) : '—'}
                          </td>
                          <td className="num-mono" style={{ textAlign: 'right' }}>{r.qty}</td>
                          <td className="num-mono" style={{ textAlign: 'right' }}>{r.feeEstimated && '估算 '}¥{f2(r.fee)}</td>
                          <td className="num-mono" style={{ textAlign: 'right', color: r.net >= 0 ? 'var(--up)' : 'var(--down)', fontWeight: 700 }}>
                            {r.net >= 0 ? '+' : ''}¥{f2(r.net)}
                          </td>
                          <td>
                            <span style={{
                              fontSize: '11px',
                              padding: '1px 6px',
                              borderRadius: '4px',
                              background: r.isDuplicate ? 'var(--surface2)' : 'var(--info-bg)',
                              color: r.isDuplicate ? 'var(--mute)' : 'var(--info-d)',
                              fontWeight: 700,
                            }}>
                              {r.isDuplicate ? '重复·跳过' : r.partialMatch ? '待拆分' : r.isVoucherUpgrade ? '核销升级' : '纯新增'}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="modal-ft" style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', padding: '10px 14px', borderTop: '1px solid var(--line)' }}>
          <button type="button" className="mini" onClick={onClose}>取消</button>
          {tab === 'positions' ? (
            <button
              type="button"
              className="mini primary"
              disabled={!posPreview || !posPreview.items.length}
              onClick={handleConfirmPositions}
              style={{ padding: '6px 16px', fontWeight: 700 }}
            >
              ✅ 确认一键对齐 ({posPreview?.items?.length || 0} 只)
            </button>
          ) : (
            <button
              type="button"
              className="mini primary"
              disabled={!tradePreview?.importableCount || partial}
              onClick={handleConfirmTrades}
              style={{ padding: '6px 16px', fontWeight: 700 }}
            >
              📥 确认导入台账 ({tradePreview?.importableCount || 0} 笔)
            </button>
          )}
        </div>
      </div>
    </ModalLayer>
  );
}
