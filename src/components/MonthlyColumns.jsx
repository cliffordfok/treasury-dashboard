const PLOT_HEIGHT = 132;

const formatCompact = (value) => {
  const absolute = Math.abs(value);
  const sign = value < 0 ? '−' : '';
  if (absolute >= 1_000_000) return `${sign}${Number((absolute / 1_000_000).toFixed(1))}M`;
  if (absolute >= 1000) return `${sign}${Number((absolute / 1000).toFixed(absolute >= 10000 ? 0 : 1))}K`;
  return `${sign}${Math.round(absolute)}`;
};

// One column per month. Bars show interest only; principal repayments are often a
// hundred times larger, so they appear as labelled markers instead of a second scale.
export default function MonthlyColumns({ items, height = PLOT_HEIGHT, label }) {
  const maxPositive = Math.max(0, ...items.map(({ value }) => value));
  const maxNegative = Math.max(0, ...items.map(({ value }) => -value));
  const range = maxPositive + maxNegative || 1;
  const baseline = height * (maxNegative > 0 ? maxPositive / range : 1);
  const hasPrincipal = items.some(({ principal }) => principal);

  return (
    <ol
      className={`month-columns ${maxNegative > 0 ? 'has-negative' : ''}`}
      aria-label={label}
      style={{ '--plot-height': `${height}px`, '--baseline': `${baseline}px`, '--columns': items.length }}
    >
      {items.map(({ key, month, note, value, principal = 0, tone = '', description }) => {
        const barHeight = value === 0 ? 0 : Math.max(3, (Math.abs(value) / range) * height);
        return (
          <li key={key} className={tone && `is-${tone}`} title={description} aria-label={description}>
            <div className="month-plot">
              {value !== 0 && (
                <>
                  <span
                    className={`month-bar ${value < 0 ? 'is-negative' : ''}`}
                    style={value < 0 ? { top: 'var(--baseline)', height: barHeight } : { bottom: 'calc(var(--plot-height) - var(--baseline))', height: barHeight }}
                  />
                  <span
                    className="month-value"
                    style={value < 0
                      ? { top: `calc(var(--baseline) + ${barHeight + 5}px)` }
                      : { bottom: `calc(var(--plot-height) - var(--baseline) + ${barHeight + 5}px)` }}
                  >
                    {formatCompact(value)}
                  </span>
                </>
              )}
            </div>
            <span className="month-name">{month}<small>{note}</small></span>
            {hasPrincipal && <span className="month-principal">{principal !== 0 && formatCompact(principal)}</span>}
          </li>
        );
      })}
    </ol>
  );
}
