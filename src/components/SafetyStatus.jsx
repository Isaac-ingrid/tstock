import React from 'react';

export default function SafetyStatus({ vaultStatus: vault, trustGateMeta, sentimentMeta, resolveVault, onExport }) {
  const stale = [['策略信任门控', trustGateMeta], ['天时总阀', sentimentMeta]]
    .filter(([, meta]) => meta.isStale);
  const unsynced = !!vault.error || !vault.ready;
  const blocked = stale.length > 0 || vault.conflict || unsynced;
  if (!blocked && sentimentMeta.degradationLevel !== 'LIMITED_SENTIMENT') return null;

  return (
    <aside className="safety-strip" role={blocked ? 'alert' : 'status'}>
      <div className="safety-summary">
        <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none"
          stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 3 1.5 21h21L12 3ZM12 9v5m0 3v.25" />
        </svg>
        <strong>{blocked ? '暂停新增风险 · 可减仓与对账' : '情绪数据降级'}</strong>
        {!blocked && <span>仅稳健可买，黄灯总仓内最多 0.5R · 正倒 T 限可卖股数的一半</span>}
        {stale.map(([name, meta]) => (
          <span className="safety-chip" key={name}>
            {name} · {meta.error || (meta.loading ? '校验中' : meta.loaded ? '数据已过期' : '未就绪')}
          </span>
        ))}
        {vault.conflict ? <>
          <span className="safety-chip conflict">云金库版本冲突</span>
          <span>{vault.corrupt ? vault.error : '本地记录已保留，请先备份并核对现金与成交。'}</span>
        </> : unsynced && <span className="safety-chip">金库未同步 {vault.error}</span>}
      </div>
      {(vault.conflict || unsynced) && (
        <div className="terminal-actions safety-actions" role="group" aria-label="云金库同步">
          {vault.conflict ? <>
            {!vault.corrupt && <>
              {onExport && <button type="button" className="ghost" onClick={() => onExport?.()}>导出备份</button>}
              <button type="button" className="primary" onClick={() => resolveVault('keep')}>保留本地并推送</button>
              <button type="button" onClick={() => resolveVault('merge')}>合并后同步</button>
            </>}
            <button type="button" className="danger" onClick={() => resolveVault('pull')}>放弃本地拉取云端</button>
          </> : <button type="button" onClick={() => resolveVault('retry')}>重试同步</button>}
        </div>
      )}
    </aside>
  );
}
