import { z } from 'zod';

/**
 * Provider-agnostic ICP vocabulary (ADR-0042, AIC-OUT-16). The AI's proposals are mapped onto
 * these values; the editor only offers these values. Mapping to a data provider's own
 * vocabulary happens in Phase 2 with the provider choice.
 */

export const INDUSTRIES = [
  'Accounting',
  'Advertising and marketing',
  'Agriculture',
  'Architecture and planning',
  'Automotive',
  'Aviation and aerospace',
  'Banking',
  'Biotechnology',
  'Chemicals',
  'Civic and social organizations',
  'Clean energy',
  'Construction',
  'Consulting',
  'Consumer electronics',
  'Consumer goods',
  'Cybersecurity',
  'E-commerce',
  'Education',
  'Energy and utilities',
  'Engineering',
  'Entertainment and media',
  'Environmental services',
  'Events',
  'Facilities services',
  'Fashion and apparel',
  'Financial services',
  'Fintech',
  'Food and beverages',
  'Gaming',
  'Government',
  'Healthcare',
  'Hospitality',
  'Human resources and staffing',
  'Industrial machinery',
  'Information technology services',
  'Insurance',
  'Investment management',
  'Legal services',
  'Logistics and supply chain',
  'Manufacturing',
  'Medical devices',
  'Mining and metals',
  'Non-profit',
  'Oil and gas',
  'Packaging and containers',
  'Pharmaceuticals',
  'Printing and publishing',
  'Professional services',
  'Real estate',
  'Research',
  'Restaurants',
  'Retail',
  'Security services',
  'Software',
  'Sports and recreation',
  'Telecommunications',
  'Transportation',
  'Travel and tourism',
  'Venture capital and private equity',
  'Wholesale',
] as const;
export const IndustrySchema = z.enum(INDUSTRIES);
export type Industry = z.infer<typeof IndustrySchema>;

export const EMPLOYEE_RANGES = [
  '1-10',
  '11-50',
  '51-200',
  '201-500',
  '501-1000',
  '1001-5000',
  '5001-10000',
  '10001+',
] as const;
export const EmployeeRangeSchema = z.enum(EMPLOYEE_RANGES);
export type EmployeeRange = z.infer<typeof EmployeeRangeSchema>;

export const REVENUE_RANGES = [
  '<1M',
  '1M-10M',
  '10M-50M',
  '50M-100M',
  '100M-500M',
  '500M-1B',
  '1B+',
] as const;
export const RevenueRangeSchema = z.enum(REVENUE_RANGES);
export type RevenueRange = z.infer<typeof RevenueRangeSchema>;

export const SENIORITIES = [
  'C_LEVEL',
  'VP',
  'DIRECTOR',
  'MANAGER',
  'SENIOR',
  'ENTRY',
  'OWNER',
  'PARTNER',
] as const;
export const SenioritySchema = z.enum(SENIORITIES);
export type Seniority = z.infer<typeof SenioritySchema>;

export const SENIORITY_LABELS: Record<Seniority, string> = {
  C_LEVEL: 'C-level',
  VP: 'VP',
  DIRECTOR: 'Director',
  MANAGER: 'Manager',
  SENIOR: 'Senior',
  ENTRY: 'Entry',
  OWNER: 'Owner',
  PARTNER: 'Partner',
};

export const DEPARTMENTS = [
  'Executive',
  'Sales',
  'Marketing',
  'Operations',
  'Finance',
  'Human resources',
  'Engineering',
  'Information technology',
  'Product',
  'Customer success',
  'Legal',
  'Procurement',
  'Supply chain',
  'Research and development',
  'Clinical',
  'Education',
  'Facilities',
  'Security',
] as const;
export const DepartmentSchema = z.enum(DEPARTMENTS);
export type Department = z.infer<typeof DepartmentSchema>;

/** Where a lead is in the funnel. */
export const LEAD_STAGES = [
  'NEW',
  'QUALIFIED',
  'ENROLLED',
  'CONTACTED',
  'REPLIED',
  'INTERESTED',
  'MEETING_BOOKED',
  'WON',
  'LOST',
  'DISQUALIFIED',
  'NOT_INTERESTED',
] as const;
