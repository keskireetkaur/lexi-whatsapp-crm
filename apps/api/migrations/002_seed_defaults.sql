-- 002_seed_defaults.sql
-- Starting lists from the FRD. Administrators can change them later.

INSERT INTO stages (name, position) VALUES
  ('New Lead', 1),
  ('Outreach', 2),
  ('Interested', 3),
  ('Demo Requested', 4),
  ('Demo Scheduled', 5),
  ('Demo Completed', 6),
  ('Negotiation / Onboarding', 7),
  ('Active Customer', 8),
  ('Inactive / Lost', 9)
ON CONFLICT (name) DO NOTHING;

INSERT INTO requirement_tags (name) VALUES
  ('Legal Research'),
  ('Contract Review'),
  ('Document Analysis'),
  ('Legal Drafting'),
  ('Case Management'),
  ('General Product Enquiry'),
  ('Technical Assistance'),
  ('Subscription / Pricing Enquiry'),
  ('Other / Unclassified')
ON CONFLICT (name) DO NOTHING;
