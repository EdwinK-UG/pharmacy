/**
 * Generic names that are easily taken for another medicine. When one of these was heard and
 * stock has nothing by that name, a similar name is a different medicine, not a misspelling.
 */
const names =
  'acetazolamide aciclovir albendazole alendronate allopurinol amiloride aminophylline amiodarone amitriptyline amlodipine amoxicillin ampicillin atenolol atorvastatin azathioprine azithromycin baclofen beclomethasone betamethasone bisoprolol bromocriptine budesonide bumetanide bupropion buspirone captopril carbamazepine carbimazole carvedilol cefaclor cefadroxil cefalexin cefazolin cefepime cefixime cefotaxime cefpodoxime ceftazidime ceftriaxone cefuroxime cephalexin cetirizine chloramphenicol chloroquine chlorpheniramine chlorpromazine chlorpropamide cimetidine cinnarizine ciprofloxacin citalopram clarithromycin clindamycin clobetasol clomifene clomiphene clomipramine clonazepam clonidine clopidogrel clotrimazole cloxacillin clozapine codeine colchicine cyclizine cyproheptadine desloratadine dexamethasone diazepam diclofenac dicloxacillin digoxin diltiazem dobutamine domperidone dopamine doxazosin doxycycline duloxetine enalapril ephedrine epinephrine ergometrine erythromycin escitalopram esomeprazole ethambutol famotidine felodipine flucloxacillin fluconazole fludrocortisone fluoxetine furosemide gabapentin glibenclamide gliclazide glimepiride glipizide griseofulvin haloperidol hydralazine hydrochlorothiazide hydrocortisone hydroxychloroquine hydroxyzine ibuprofen imipramine indapamide indomethacin isoniazid itraconazole ivermectin ketoconazole ketoprofen ketorolac labetalol lamivudine lamotrigine lansoprazole levamisole levetiracetam levocetirizine levofloxacin levothyroxine linezolid lisinopril loperamide loratadine lorazepam losartan mebendazole meloxicam metformin methimazole methotrexate methyldopa methylprednisolone metoclopramide metolazone metoprolol metronidazole miconazole midazolam mifepristone misoprostol montelukast moxifloxacin naproxen nifedipine nitrazepam nitrofurantoin norfloxacin nortriptyline nystatin ofloxacin olanzapine omeprazole ondansetron ornidazole oxytetracycline pantoprazole paroxetine perindopril phenobarbital phenytoin pioglitazone piroxicam prazosin praziquantel prednisolone prednisone pregabalin primaquine procainamide prochlorperazine promazine promethazine propranolol propylthiouracil pyrazinamide pyridoxine quetiapine quinidine quinine rabeprazole ramipril ranitidine rifampicin risperidone ropinirole rosuvastatin salbutamol secnidazole sertraline sildenafil simvastatin spironolactone sulfadiazine sulfadoxine sulfasalazine sumatriptan tadalafil tamoxifen tamsulosin telmisartan tenofovir terazosin terbinafine terbutaline tetracycline theophylline thiamine tinidazole tizanidine torsemide tramadol trazodone triamcinolone trihexyphenidyl valsartan verapamil warfarin zidovudine';
export const medicineNames: ReadonlySet<string> = new Set(names.split(' '));

let register: Readonly<Record<string, string>> = {};
/** Names of the medicines that are registered in Uganda, as they are spoken. Empty until loaded. */
export const registeredNames = () => Object.keys(register);
/** The figures in the strengths a name is registered with, such as "5 10". Empty if not known. */
export const registeredFigures = (name: string) => register[name] ?? '';
/**
 * Load them once. They only tell a medicine that stock does not have from one with a similar name,
 * so voice orders work without them too.
 */
export async function loadRegisteredNames() {
  if (registeredNames().length) return;
  try {
    register = (await import('./voice-register.json')).default;
  } catch {
    // The next recording tries again.
  }
}
