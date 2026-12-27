require('node:http').createServer((q, r) => r.end('<h1>Shop</h1>\n')).listen(process.env.PORT);
