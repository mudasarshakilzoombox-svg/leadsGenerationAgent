import { describe, expect, it } from 'vitest';
import {
  countryCode,
  csvCell,
  csvLine,
  detectMapping,
  displayFileName,
  domainFromWebsite,
  hasCsvExtension,
  isValidEmail,
  mappingProblem,
  normalizeRow,
  rowProblem,
  sniffCsv,
} from './import-rows.js';

const bytes = (s: string) => new TextEncoder().encode(s);

describe('sniffCsv (TM-08)', () => {
  it('accepts UTF-8 text, with or without a BOM', () => {
    expect(sniffCsv(bytes('email,name\na@b.co,Ann\n'))).toEqual({
      ok: true,
      encoding: 'utf-8',
      bom: false,
    });
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...bytes('email\n')]);
    expect(sniffCsv(bom)).toEqual({ ok: true, encoding: 'utf-8', bom: true });
  });

  it('falls back to windows-1252 for spreadsheet exports that are not UTF-8', () => {
    // "Müller" in windows-1252: ü = 0xFC, invalid on its own in UTF-8.
    const sample = new Uint8Array([...bytes('name\nM'), 0xfc, ...bytes('ller,Zürich-ish data\n')]);
    expect(sniffCsv(sample)).toMatchObject({ ok: true, encoding: 'windows-1252' });
  });

  it('rejects binary files and renamed spreadsheets', () => {
    expect(sniffCsv(new Uint8Array([0x65, 0x00, 0x66]))).toEqual({ ok: false, reason: 'binary' });
    expect(sniffCsv(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14]))).toEqual({
      ok: false,
      reason: 'binary',
    });
    expect(sniffCsv(bytes('%PDF-1.7'))).toEqual({ ok: false, reason: 'binary' });
    expect(sniffCsv(new Uint8Array())).toEqual({ ok: false, reason: 'empty' });
  });

  it('keeps file names for display only', () => {
    expect(displayFileName('../../etc/passwd')).toBe('passwd');
    expect(displayFileName('C:\\Users\\me\\leads<script>.csv')).toBe('leadsscript.csv');
    expect(displayFileName(undefined)).toBe('import.csv');
    expect(hasCsvExtension('Leads.CSV')).toBe(true);
    expect(hasCsvExtension('leads.csv.exe')).toBe(false);
  });
});

describe('mapping (DISC-04 AC1)', () => {
  it('auto-detects common headers, each field once', () => {
    expect(
      detectMapping([
        'Email Address',
        'First Name',
        'Last Name',
        'Job Title',
        'Company',
        'Website',
        'Notes',
        'E-mail',
      ]),
    ).toEqual({
      'Email Address': 'email',
      'First Name': 'firstName',
      'Last Name': 'lastName',
      'Job Title': 'title',
      Company: 'companyName',
      Website: 'companyWebsite',
      Notes: null,
      'E-mail': null,
    });
  });

  it('needs email or a name, and only real columns', () => {
    const columns = ['Email', 'Name', 'First', 'Last'];
    expect(mappingProblem({ Email: 'email' }, columns)).toBeNull();
    expect(mappingProblem({ Name: 'fullName' }, columns)).toBeNull();
    expect(mappingProblem({ First: 'firstName', Last: 'lastName' }, columns)).toBeNull();
    expect(mappingProblem({ First: 'firstName' }, columns)).toBe('NO_EMAIL_OR_NAME');
    expect(mappingProblem({ Ghost: 'email' }, columns)).toBe('UNKNOWN_COLUMN');
  });
});

describe('rows (DISC-04 AC3)', () => {
  const mapping = {
    Email: 'email',
    Name: 'fullName',
    Title: 'title',
    Website: 'companyWebsite',
    LinkedIn: 'linkedinUrl',
    Country: 'country',
  } as const;

  it('normalises a row: name split, website → domain, country → ISO-2', () => {
    expect(
      normalizeRow(
        {
          Email: ' maya.chen@Fernhill.io ',
          Name: 'Maya Lin Chen',
          Title: 'VP Sales',
          Website: 'https://www.fernhill.io/about',
          LinkedIn: 'linkedin.com/in/maya',
          Country: 'Germany',
        },
        mapping,
      ),
    ).toEqual({
      email: 'maya.chen@Fernhill.io',
      firstName: 'Maya',
      lastName: 'Lin Chen',
      fullName: 'Maya Lin Chen',
      title: 'VP Sales',
      companyName: null,
      companyDomain: 'fernhill.io',
      linkedinUrl: 'https://linkedin.com/in/maya',
      country: 'DE',
    });
  });

  it('takes the company domain from a business email, never from webmail', () => {
    expect(normalizeRow({ Email: 'ann@acme.co.uk' }, { Email: 'email' }).companyDomain).toBe(
      'acme.co.uk',
    );
    expect(normalizeRow({ Email: 'ann@gmail.com' }, { Email: 'email' }).companyDomain).toBeNull();
  });

  it('classifies invalid and personal rows', () => {
    const row = (patch: Partial<Record<string, string>>) =>
      normalizeRow(patch as Record<string, string>, mapping);
    expect(rowProblem(row({ Title: 'CEO' }))).toBe('MISSING_EMAIL_AND_NAME');
    expect(rowProblem(row({ Email: 'not-an-email' }))).toBe('INVALID_EMAIL');
    expect(rowProblem(row({ Email: 'ann@gmail.com' }))).toBe('WEBMAIL');
    expect(rowProblem(row({ Name: 'Ann Lee' }))).toBeNull();
    expect(rowProblem(row({ Email: 'ann@acme.com' }))).toBeNull();
  });

  it('stores formula-looking cells as plain text (escaping happens on output)', () => {
    const r = normalizeRow(
      { Email: 'x@acme.com', Title: '=HYPERLINK("http://evil","x")' },
      mapping,
    );
    expect(r.title).toBe('=HYPERLINK("http://evil","x")');
  });

  it('validates emails, websites and countries', () => {
    expect(isValidEmail('a.b+tag@sub.acme.io')).toBe(true);
    expect(isValidEmail('a@b')).toBe(false);
    expect(isValidEmail('a b@acme.io')).toBe(false);
    expect(domainFromWebsite('acme')).toBeNull();
    expect(domainFromWebsite('http://Shop.Acme.com:8080/x')).toBe('shop.acme.com');
    expect(countryCode('usa')).toBe('US');
    expect(countryCode('gb')).toBe('GB');
    expect(countryCode('Atlantis')).toBeNull();
  });
});

describe('csv output (SECURITY §7.4)', () => {
  it('neutralises formulas and quotes as needed', () => {
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('+44 20')).toBe("'+44 20");
    expect(csvCell('-x')).toBe("'-x");
    expect(csvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(csvCell('\tcmd')).toBe("'\tcmd");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell(12)).toBe('12');
    expect(csvLine(['row', 'reason'])).toBe('row,reason\r\n');
  });
});
