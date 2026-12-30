import PythonGenerator from './src/codegen/PythonGenerator.js';
import JavaScriptGenerator from './src/codegen/JavaScriptGenerator.js';
import RGenerator from './src/codegen/RGenerator.js';
import CSharpGenerator from './src/codegen/CSharpGenerator.js';
import CurlGenerator from './src/codegen/CurlGenerator.js';
import GoGenerator from './src/codegen/GoGenerator.js';
import JavaGenerator from './src/codegen/JavaGenerator.js';
import RustGenerator from './src/codegen/RustGenerator.js';
import DownloadRequestGenerator from './src/codegen/DownloadRequestGenerator.js';
import DuckDbSqlGenerator from './src/codegen/DuckDbSqlGenerator.js';

/**
 * All available code generators, ordered by display preference.
 * Python is first as the most common STAC client language.
 */
export default [
  CSharpGenerator,
  CurlGenerator,
  GoGenerator,
  JavaGenerator,
  JavaScriptGenerator,
  PythonGenerator,
  RGenerator,
  RustGenerator
];

export const defaultGenerator = PythonGenerator;

// The download feature's own reproducibility tabs (the @cngeo design doc's
// §2.3/§2.9: a DownloadRequest, and its DuckDB SQL equivalent). Kept out of
// the default export above on purpose -- that array feeds the STAC API
// search view's "Example code" modal, whose tabs are rendered from a
// `(catalogHref, searchLink)` search generator, not a DownloadRequest. A
// download tab there would have nothing to render from and would show up
// empty on every search page, so the download feature's own UI imports
// this export instead.
export const downloadGenerators = [
  DownloadRequestGenerator,
  DuckDbSqlGenerator
];
