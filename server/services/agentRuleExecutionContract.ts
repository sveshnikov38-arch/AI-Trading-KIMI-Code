export const AGENT_RULE_EXECUTION_CONTRACT_VERSION = 1 as const;
export const AGENT_RULE_TIMEFRAME_UNSPECIFIED = 'UNSPECIFIED' as const;

export type AgentRuleExecutionAction = 'SCORE_BONUS' | 'SCORE_PENALTY';
export type AgentRuleExecutionDirection = 'POSITIVE_CONTRIBUTION' | 'NEGATIVE_CONTRIBUTION' | 'SUPPORT' | 'OPPOSE';

export interface AgentRuleExecutionContract {
  version: typeof AGENT_RULE_EXECUTION_CONTRACT_VERSION;
  scope: {
    symbol: string;
    side: 'LONG' | 'SHORT';
    signalFamily: string;
    marketRegime: string;
    market: 'PAPER' | 'REAL';
    marketType: 'SPOT' | 'FUTURES';
    timeframe: string;
  };
  action: {
    type: AgentRuleExecutionAction;
    points: 1;
  };
}

export interface AgentRuleExecutionContext {
  symbol: string;
  side?: 'LONG' | 'SHORT';
  signalFamily?: string;
  marketRegime?: string;
  market?: 'PAPER' | 'REAL';
  marketType?: 'SPOT' | 'FUTURES';
  timeframe?: string;
}

function clean(value: unknown, maxLength = 120): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function comparable(value: unknown): string {
  return clean(value).toUpperCase().replace(/\s+/g, ' ');
}

function comparableSymbol(value: unknown): string {
  const normalized = comparable(value).replace(/[^A-Z0-9]/g, '');
  return normalized.endsWith('USDTUSDT') ? normalized.slice(0, -4) : normalized;
}

export function buildAgentRuleExecutionContract(input: {
  symbol: string;
  side: 'LONG' | 'SHORT';
  signalFamily: string;
  marketRegime: string;
  market: 'PAPER' | 'REAL';
  marketType: 'SPOT' | 'FUTURES';
  timeframe?: string;
  direction: AgentRuleExecutionDirection;
}): AgentRuleExecutionContract {
  return {
    version: AGENT_RULE_EXECUTION_CONTRACT_VERSION,
    scope: {
      symbol: clean(input.symbol).toUpperCase(),
      side: input.side,
      signalFamily: clean(input.signalFamily).toUpperCase(),
      marketRegime: clean(input.marketRegime).toUpperCase(),
      market: input.market,
      marketType: input.marketType,
      timeframe: clean(input.timeframe, 30).toUpperCase() || AGENT_RULE_TIMEFRAME_UNSPECIFIED
    },
    action: {
      type: input.direction === 'POSITIVE_CONTRIBUTION' || input.direction === 'SUPPORT'
        ? 'SCORE_BONUS'
        : 'SCORE_PENALTY',
      points: 1
    }
  };
}

export function isValidAgentRuleExecutionContract(value: unknown): value is AgentRuleExecutionContract {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const contract = value as Partial<AgentRuleExecutionContract>;
  const scope = contract.scope;
  const action = contract.action;
  if (contract.version !== AGENT_RULE_EXECUTION_CONTRACT_VERSION || !scope || !action) return false;
  if (!clean(scope.symbol, 80) || !['LONG', 'SHORT'].includes(scope.side)) return false;
  if (!clean(scope.signalFamily) || !clean(scope.marketRegime)) return false;
  if (!['PAPER', 'REAL'].includes(scope.market) || !['SPOT', 'FUTURES'].includes(scope.marketType)) return false;
  if (!clean(scope.timeframe, 30)) return false;
  return (action.type === 'SCORE_BONUS' || action.type === 'SCORE_PENALTY') && action.points === 1;
}

/**
 * Contract rules fail closed: incomplete or malformed context is NO_MATCH, never a block.
 * UNSPECIFIED records that the decision seed had no trustworthy timeframe; it does not invent one.
 */
export function matchesAgentRuleExecutionContract(
  value: unknown,
  context: AgentRuleExecutionContext
): value is AgentRuleExecutionContract {
  if (!isValidAgentRuleExecutionContract(value) || !context) return false;
  const scope = value.scope;
  if (comparableSymbol(scope.symbol) !== comparableSymbol(context.symbol)) return false;
  if (scope.side !== context.side) return false;
  if (comparable(scope.signalFamily) !== comparable(context.signalFamily)) return false;
  if (comparable(scope.marketRegime) !== comparable(context.marketRegime)) return false;
  if (scope.market !== context.market || scope.marketType !== context.marketType) return false;
  if (scope.timeframe !== AGENT_RULE_TIMEFRAME_UNSPECIFIED
    && comparable(scope.timeframe) !== comparable(context.timeframe)) return false;
  return true;
}
