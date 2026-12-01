import type { IndexedProduct } from './types.js';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const GENERICS = [
  'paracetamol',
  'amoxicillin',
  'metronidazole',
  'artemether lumefantrine',
  'ciprofloxacin',
  'ibuprofen',
  'diclofenac',
  'omeprazole',
  'azithromycin',
  'cetirizine',
  'loratadine',
  'salbutamol',
  'metformin',
  'amlodipine',
  'losartan',
  'atorvastatin',
  'cotrimoxazole',
  'doxycycline',
  'erythromycin',
  'fluconazole',
  'albendazole',
  'mebendazole',
  'zinc sulfate',
  'oral rehydration salts',
  'prednisolone',
  'dexamethasone',
  'hydrocortisone',
  'clotrimazole',
  'gentamicin',
  'ceftriaxone',
  'cefixime',
  'amoxicillin clavulanate',
  'pantoprazole',
  'domperidone',
  'ondansetron',
  'loperamide',
  'hyoscine butylbromide',
  'tramadol',
  'naproxen',
  'meloxicam',
];

const BRAND_PREFIXES = [
  'Panadol',
  'Amoxyl',
  'Flagyl',
  'Coartem',
  'Augmentin',
  'Ciproxin',
  'Brufen',
  'Voltaren',
  'Losec',
  'Zithromax',
  'Zyrtec',
  'Ventolin',
  'Glucophage',
  'Norvasc',
  'Lipitor',
  'Septrin',
  'Doxycap',
  'Diflucan',
  'Zentel',
  'Mediphar',
  'KampalaCare',
  'ReneMed',
  'CiplaMed',
  'Abacus',
  'Cosmos',
  'QualityChem',
  'Shelys',
  'Laborex',
  'DawaPlus',
  'VitaCure',
];

const STRENGTHS = [
  '100mg',
  '120mg/5ml',
  '125mg/5ml',
  '200mg',
  '250mg',
  '250mg/5ml',
  '400mg',
  '500mg',
  '1g',
  '20mg',
  '40mg',
  '5mg',
  '10mg',
  '50mg',
  '80/480mg',
  '625mg',
];

const FORMS = [
  'tablet',
  'capsule',
  'syrup',
  'suspension',
  'injection',
  'cream',
  'ointment',
  'drops',
  'inhaler',
  'sachet',
];

export function generateSyntheticProducts(count = 20_000, seed = 20261127): IndexedProduct[] {
  const rand = mulberry32(seed);
  const products: IndexedProduct[] = [];

  // Deterministic anchor items for exact assertions
  products.push(
    {
      id: 'prod-anchor-pcm-500',
      brandName: 'Panadol Extra',
      genericName: 'paracetamol',
      synonyms: ['pcm', 'acetaminophen'],
      strength: '500mg',
      dosageForm: 'tablet',
      barcodes: ['6161100000001'],
      salesFreq: 5980,
      inStock: true,
    },
    {
      id: 'prod-anchor-amox-500',
      brandName: 'Amoxyl',
      genericName: 'amoxicillin',
      synonyms: ['amox'],
      strength: '500mg',
      dosageForm: 'capsule',
      barcodes: ['6161100000002'],
      salesFreq: 5860,
      inStock: true,
    },
    {
      id: 'prod-anchor-flagyl-400',
      brandName: 'Flagyl',
      genericName: 'metronidazole',
      synonyms: ['metro'],
      strength: '400mg',
      dosageForm: 'tablet',
      barcodes: ['6161100000003'],
      salesFreq: 5740,
      inStock: true,
    },
    {
      id: 'prod-anchor-coartem',
      brandName: 'Coartem',
      genericName: 'artemether lumefantrine',
      synonyms: ['al'],
      strength: '80/480mg',
      dosageForm: 'tablet',
      barcodes: ['6161100000004'],
      salesFreq: 5910,
      inStock: true,
    },
  );

  for (let i = products.length; i < count; i++) {
    const generic = GENERICS[Math.floor(rand() * GENERICS.length)] ?? 'paracetamol';
    const brandBase = BRAND_PREFIXES[Math.floor(rand() * BRAND_PREFIXES.length)] ?? 'Mediphar';
    const strength = STRENGTHS[Math.floor(rand() * STRENGTHS.length)] ?? '500mg';
    const dosageForm = FORMS[Math.floor(rand() * FORMS.length)] ?? 'tablet';
    const variant = Math.floor(i / 40) + 1;
    const barcode = String(6161100000000 + i);
    // Zipf-like frequency distribution
    const salesFreq = Math.floor(Math.pow(rand(), 4) * 1000);
    const inStock = rand() > 0.12;

    products.push({
      id: `prod-${String(i).padStart(5, '0')}`,
      brandName: `${brandBase} ${variant}`,
      genericName: generic,
      synonyms: [],
      strength,
      dosageForm,
      barcodes: [barcode],
      salesFreq,
      inStock,
    });
  }

  return products;
}

export const SYNTHETIC_BENCHMARK_QUERIES: readonly string[] = [
  'pcm',
  'pcm 500',
  'paracetamol 500',
  'paracetmol',
  'amox 500',
  'amoxicilin 500',
  'flagyl',
  'metronidazole 400',
  'coartem',
  'artemether',
  'al 80/480',
  'augmentin 625',
  'cipro 500',
  'ibuprofen 400',
  'omeprazole 20',
  'azithromycin 500',
  'cetirizine 10',
  'salbutamol',
  'metformin 500',
  'amlodipine 5',
  'paracetamol syr',
  'amox susp',
  'ceftriaxone inj',
  'clotrimazole cream',
  '6161100000001',
  '6161100012345',
  '6161100019999',
  'panad',
  'diclof',
  'flucon',
  'albend',
  'prednis',
  'dexameth',
  'gentamic',
  'ondanset',
  'loperam',
  'hyoscin',
  'tramad',
  'meloxic',
  'pantopraz',
];
