export type KnowledgeRuleLifecycleStatus =
  | 'CANDIDATE'
  | 'SHADOW'
  | 'ACTIVE'
  | 'REJECTED'
  | 'SUPERSEDED'
  | 'ARCHIVED';

export interface KnowledgeRuleLifecycleFields {
  id?: string;
  lifecycleStatus?: KnowledgeRuleLifecycleStatus | string;
  isArchived?: boolean;
  ruleFamilyId?: string;
  ruleVersion?: number;
  parentRuleId?: string;
  supersedesRuleId?: string;
  validationStatus?: string;
  source?: string;
  createdAt?: number;
  updatedAt?: number;
}

/**
 * Legacy rules did not have a lifecycle and remain active for backward compatibility.
 * Every explicitly non-active lifecycle is fail-closed, regardless of isArchived.
 */
export function getKnowledgeRuleLifecycle(
  rule: KnowledgeRuleLifecycleFields | null | undefined
): KnowledgeRuleLifecycleStatus {
  if (!rule) return 'ARCHIVED';
  if (rule.isArchived === true) return 'ARCHIVED';
  const status = String(rule.lifecycleStatus || '').toUpperCase();
  if (
    status === 'CANDIDATE' ||
    status === 'SHADOW' ||
    status === 'ACTIVE' ||
    status === 'REJECTED' ||
    status === 'SUPERSEDED' ||
    status === 'ARCHIVED'
  ) {
    return status;
  }
  return 'ACTIVE';
}

export function isKnowledgeRuleActive(
  rule: KnowledgeRuleLifecycleFields | null | undefined
): boolean {
  return getKnowledgeRuleLifecycle(rule) === 'ACTIVE';
}

export function isKnowledgeRuleArchived(
  rule: KnowledgeRuleLifecycleFields | null | undefined
): boolean {
  return getKnowledgeRuleLifecycle(rule) === 'ARCHIVED';
}

export function isCurrentKnowledgeRuleCandidate(
  rule: KnowledgeRuleLifecycleFields | null | undefined
): boolean {
  return getKnowledgeRuleLifecycle(rule) === 'CANDIDATE';
}
