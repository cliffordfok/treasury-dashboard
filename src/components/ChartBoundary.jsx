import { Component } from 'react';

// Keeps a chart that cannot load or draw from taking the whole ledger down.
export default class ChartBoundary extends Component {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error) {
    console.error('圖表未能顯示：', error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="chart-placeholder" role="alert">
        <p>圖表未能載入，帳本資料不受影響。</p>
        <button type="button" onClick={() => window.location.reload()} className="secondary-button">重新載入</button>
      </div>
    );
  }
}
