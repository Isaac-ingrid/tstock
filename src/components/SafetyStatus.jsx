import React from 'react';

export default function SafetyStatus({ vaultStatus: vault, trustGateMeta, sentimentMeta, resolveVault }) {
  const warnings = [['策略信任门控', trustGateMeta], ['天时总阀', sentimentMeta]]
    .filter(([, meta]) => meta.isStale)
    .map(([name, meta]) => name + ' ' + (meta.error || (meta.loaded ? '数据已过期' : '未就绪')));
  if (!warnings.length && !vault.error && !vault.conflict && vault.ready) {
    if (sentimentMeta.degradationLevel !== 'LIMITED_SENTIMENT') return null;
    return <aside role="status" style={{ padding: '8px 16px', background: 'var(--warn-bg)', color: 'var(--warn)' }}>
      情绪数据降级 · 仅稳健可买，黄灯总仓内最多 0.5R · 正倒 T 限可卖股数的一半
    </aside>;
  }
  return (
    <aside role="alert" style={{ padding: '10px 16px', background: 'var(--warn-bg)', color: 'var(--text)' }}>
      <strong>暂停新增风险 · 可减仓与对账</strong> {warnings.join(' · ')}
      {vault.conflict ? (
        <div>
          {vault.corrupt ? vault.error : <>
          云金库版本冲突，已保留本地记录。请先导出备份并核对现金与成交。
          <button className="mini" onClick={() => resolveVault('keep')}>保留本地并推送</button>
          <button className="mini" onClick={() => resolveVault('merge')}>合并后同步</button>
          </>}
          <button className="mini" onClick={() => resolveVault('pull')}>放弃本地拉取云端</button>
        </div>
      ) : vault.error || !vault.ready ? (
        <div>金库未同步 {vault.error}
          <button className="mini" onClick={() => resolveVault('retry')}>重试同步</button>
        </div>
      ) : null}
    </aside>
  );
}
