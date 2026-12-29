'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {parseSource,identifierTokens}=require('../../dist/analysis/c-outline.cjs');

const named=(index,name)=>index.symbols.find(s=>s.name===name);
const lines=(...rows)=>rows.join('\n');

test('SPI driver outline keeps line spans, GNU attributes, includes, signatures and nested calls',()=>{
  const source=lines(
    '# include <linux/spi/spi.h>',
    '#include "soc/flash.h"',
    'static int flash_probe(struct spi_device *spi);',
    'static __init int',
    'flash_probe(struct spi_device *spi,',
    '            unsigned int flags) __attribute__((cold))',
    '{',
    '  u8 id[3];',
    '  if (spi_write_then_read(spi, &cmd, 1, id, sizeof(id)))',
    '    return -EIO;',
    '  return ops->register_chip(spi, flash_lookup(id));',
    '}',
    'EXPORT_SYMBOL_GPL(flash_probe);'
  ).replaceAll('\n','\r\n');
  const index=parseSource(source);
  assert.deepEqual(index.includes,[{path:'linux/spi/spi.h',line:1,angled:true},{path:'soc/flash.h',line:2,angled:false}]);
  assert.deepEqual(index.symbols,[
    {name:'flash_probe',kind:'prototype',line:3,end:3,signature:'static int flash_probe(struct spi_device *spi)'},
    {name:'flash_probe',kind:'function',line:4,end:12,
      signature:'static __init int flash_probe(struct spi_device *spi, unsigned int flags) __attribute__((cold))'}
  ]);
  assert.deepEqual(index.calls,[
    {caller:'flash_probe',callee:'spi_write_then_read',line:9},
    {caller:'flash_probe',callee:'register_chip',line:11},
    {caller:'flash_probe',callee:'flash_lookup',line:11}
  ]);
  assert.deepEqual(index.references.filter(r=>r.name==='flash_probe').map(r=>r.line),[3,5,13]);
  assert.deepEqual(index.references.filter(r=>r.name==='id').map(r=>r.line),[8,9,11]);
});

test('continued directives, constants, records and typedefs stay outside the call graph',()=>{
  const index=parseSource(lines(
    '#define CHIP_ID 0x1700UL',
    '#define READ_REG(bus, reg) \\',
    '   ({ readl((bus) + (reg)); })',
    'typedef struct spi_ops {',
    '  int (*read_id)(struct device *dev);',
    '  union result { int code; u32 val; } last;',
    '} __packed ops_t;',
    'typedef struct { u8 bytes[3]; } jedec_id_t;',
    'typedef int (*match_t)(const ops_t *ops);',
    'enum flags {',
    '  QUAD = BIT(0), FAST = GENMASK(5, 1),',
    '  SMALL',
    '};',
    'static const u32 drivers[] = { BIT(5), 2 };',
    'struct spi_ops *get_ops(void) { return current_ops; }'
  ));
  assert.deepEqual(index.calls,[]);
  assert.deepEqual(named(index,'READ_REG'),{name:'READ_REG',kind:'macro',line:2,end:3,
    signature:'#define READ_REG(bus, reg)'});
  assert.deepEqual(index.symbols.map(s=>[s.kind,s.name,s.line,s.end]),[
    ['macro','CHIP_ID',1,1],['macro','READ_REG',2,3],['struct','spi_ops',4,7],['typedef','ops_t',4,7],
    ['union','result',6,6],['typedef','jedec_id_t',8,8],['typedef','match_t',9,9],['enum','flags',10,13],
    ['constant','QUAD',11,11],['constant','FAST',11,11],['constant','SMALL',12,12],
    ['constant','drivers',14,14],['function','get_ops',15,15]
  ]);
  assert.ok(index.references.some(ref=>ref.name==='readl'&&ref.line===3));
  assert.ok(!index.references.some(ref=>ref.name==='x1700UL'));
});

test('comments, continuation lines, literals, directives and inner prototypes do not manufacture calls',()=>{
  const index=parseSource(lines(
    '/* #include "junk.h"',
    '   int phantom(void) { broken(); } */',
    '// int skipped() { not_called(); } \\',
    'int also_skipped() { fail(); }',
    'int do_work(void) {',
    '  extern int elsewhere(int);',
    '  char ch = \'}\';',
    '  const char *s = "simulation(\\\"}\\\")";',
    '  const char *raw = R"msg(quoted()"',
    '     } stray(); /*)msg";',
    '  /* x(); */',
    '  while (active()) {',
    '#if defined(CONFIG_TRACE)',
    '    trace_event();',
    '#endif',
    '    do_work();',
    '  }',
    '  return elsewhere(ch);',
    '}'
  ));
  assert.deepEqual(index.includes,[]);
  assert.deepEqual(index.symbols.map(s=>[s.name,s.line,s.end]),[['do_work',5,19]]);
  assert.deepEqual(index.calls.map(c=>[c.callee,c.line]),[
    ['active',12],['trace_event',14],['do_work',16],['elsewhere',18]
  ]);
  assert.doesNotMatch(JSON.stringify(index),/phantom|skipped|junk|broken|simulation|stray|quoted|not_called/);
});

test('C++ namespaces, classes, qualified names and C linkage keep the innermost caller',()=>{
  const index=parseSource(lines(
    'extern "C" { void reset(void); }',
    'namespace hw {',
    'class Flash {',
    'public:',
    '  int probe() const noexcept { return read_id(); }',
    '  int read_id() const;',
    '};',
    'int Flash::read_id() const { return bus.read(); }',
    '}'
  ));
  assert.deepEqual(index.symbols.map(s=>[s.name,s.kind]),[
    ['reset','prototype'],['Flash','struct'],['probe','function'],['read_id','prototype'],['read_id','function']
  ]);
  assert.deepEqual(index.calls,[
    {caller:'probe',callee:'read_id',line:5},{caller:'read_id',callee:'read',line:8}
  ]);
});

test('packed records expose pointer aliases and avoid duplicate records or constant fields',()=>{
  const index=parseSource(lines(
    'typedef struct __attribute__((packed)) nor_flash {',
    '  const char *name;',
    '  u32 id;',
    '} nor_flash, *pnor_flash;',
    'typedef u32 address_t, *address_ptr;',
    'typedef int (*compare_fn)(int, int), (*map_fn)(int);'
  ));
  assert.deepEqual(index.symbols.map(s=>[s.kind,s.name]),[
    ['struct','nor_flash'],['typedef','pnor_flash'],['typedef','address_t'],['typedef','address_ptr'],
    ['typedef','compare_fn'],['typedef','map_fn']
  ]);
  assert.ok(named(index,'pnor_flash').signature.includes('*pnor_flash'));
});

test('large C sources retain symbols and rename offsets beyond the former byte and token bounds',()=>{
  const prefix='/*'+'а'.repeat(524289)+'*/\r\n';
  const source=prefix+'int probe(void) {return 1;}';
  assert.equal(named(parseSource(source),'probe').line,2);
  assert.deepEqual(identifierTokens(source),[{value:'probe',line:2,position:prefix.length+4}]);
  assert.ok(named(parseSource('a;'.repeat(130000)+'int tail(void) {}'),'tail'));
});

test('empty, damaged and pathological sources have bounded results',t=>{
  assert.deepEqual(parseSource(''),{symbols:[],includes:[],calls:[],references:[]});
  const params=Array.from({length:200},(_,i)=>'int a'+i);
  const index=parseSource('int probe('+params.join(', ')+') { return 1; } /* unfinished');
  assert.equal(named(index,'probe').signature.length,240);
  assert.throws(()=>parseSource('struct a {'.repeat(70)+'};'.repeat(70)),RangeError);
  assert.throws(()=>parseSource({}),TypeError);
  t.mock.method(process,'availableMemory',()=>1024);
  assert.throws(()=>parseSource('int probe(void) {}'),RangeError);
  assert.throws(()=>identifierTokens('int probe(void) {}'),RangeError);
});
