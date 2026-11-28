/** Owner-controlled regulatory rule mode (PLAN §4.4, §11.1). Every regulatory rule defaults to 'off'. */
export type ComplianceRuleMode = 'off' | 'warn' | 'block';

export interface RuleDefinition {
  id: string;
  setting: string;
  cite: string;
  description: string;
}

export interface ComplianceSettings {
  preset: 'off' | 'compliance';
  logOverrides: boolean;
  classRestrictions: ComplianceRuleMode;
  rxRequired: ComplianceRuleMode;
  pharmacistOnDuty: ComplianceRuleMode;
  prescriptionBook: ComplianceRuleMode;
  classifiedDrugsBook: ComplianceRuleMode;
  controlledRegister: ComplianceRuleMode;
}

export const DEFAULT_COMPLIANCE_SETTINGS: ComplianceSettings = {
  preset: 'off',
  logOverrides: false,
  classRestrictions: 'off',
  rxRequired: 'off',
  pharmacistOnDuty: 'off',
  prescriptionBook: 'off',
  classifiedDrugsBook: 'off',
  controlledRegister: 'off',
};

export * from './wholesale.js';
export * from './pharmacist-on-duty.js';
