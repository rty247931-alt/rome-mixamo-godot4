const fs=require('node:fs');
const html=fs.readFileSync('www/index.html','utf8');
const start=html.indexOf('<script>'),end=html.lastIndexOf('</script>');
if(start<0||end<=start)throw new Error('Inline application script not found');
new Function(html.slice(start+8,end));
console.log('JuicePOS HTML inline JavaScript syntax: OK');
