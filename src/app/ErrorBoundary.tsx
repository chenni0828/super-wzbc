import { Component, type ErrorInfo, type ReactNode } from "react";
import { recordClientLog } from "../shared/clientLogger";
import "./ErrorBoundary.css";

interface ErrorBoundaryProps {
  children: ReactNode;
  onResetToHome?: () => void;
  resetKey?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: "",
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message?.trim() || "页面渲染遇到未预期异常",
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[SuperWZBC] 页面渲染异常:", error, info.componentStack);
    recordClientLog(
      "ERROR",
      "react.boundary",
      error?.message?.trim() || "页面渲染遇到未预期异常"
    );
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (
      this.state.hasError &&
      this.props.resetKey !== undefined &&
      this.props.resetKey !== prevProps.resetKey
    ) {
      this.setState({ hasError: false, errorMessage: "" });
    }
  }

  handleRetry = () => {
    this.setState({ hasError: false, errorMessage: "" });
  };

  handleGoHome = () => {
    this.setState({ hasError: false, errorMessage: "" });
    this.props.onResetToHome?.();
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div role="alert" data-testid="app-error-boundary" className="app-error">
        <h2 className="app-error__title">页面渲染遇到问题</h2>
        <p className="app-error__message">{this.state.errorMessage}</p>
        <div className="app-error__actions">
          <button
            type="button"
            className="btn-primary"
            onClick={this.handleRetry}
          >
            重新加载
          </button>
          {this.props.onResetToHome && (
            <button
              type="button"
              className="btn-secondary"
              onClick={this.handleGoHome}
            >
              返回首页
            </button>
          )}
        </div>
      </div>
    );
  }
}
