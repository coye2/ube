import struct,zipfile,sqlite3,os,shutil
class B:
    def __init__(s): s.b=''
    def u(s,v,n): s.b+=format(v&((1<<n)-1),f'0{n}b') if n else ''; return s
    def out(s): t=s.b+'0'*(-len(s.b)%8); return bytes(int(t[i:i+8],2) for i in range(0,len(t),8))
def rect(x0,x1,y0,y1): return B().u(16,5).u(x0,16).u(x1,16).u(y0,16).u(y1,16).out()
def tag(c,d): return struct.pack('<HI',c<<6|63,len(d))+d
def shape(i,x,y,w,h,rgb):
    b=B().u(1,4).u(0,4).u(0,1).u(0b00101,5).u(16,5).u(x,16).u(y,16).u(1,1)
    def e(dx,dy): b.u(1,1).u(1,1).u(14,4); b.u(1,1).u(dx,16).u(dy,16)
    for d in((w,0),(0,h),(-w,0),(0,-h)): e(*d)
    b.u(0,6); return tag(2,struct.pack('<H',i)+rect(x,x+w,y,y+h)+bytes([1,0])+bytes(rgb)+bytes([0])+b.out())
def place(i,d): return tag(26,bytes([2])+struct.pack('<HH',d,i))
def swf(tags):
    body=rect(0,640*20,0,480*20)+struct.pack('<HH',24<<8,1)+b''.join(tags)+tag(1,b'')+tag(0,b''); return b'FWS'+bytes([8])+struct.pack('<I',8+len(body))+body
geturl=lambda u,t:(lambda d:bytes([0x83])+struct.pack('<H',len(d))+d)(u.encode()+b'\0'+t.encode()+b'\0')
fp='Flashpoint'; shutil.rmtree(fp,ignore_errors=True); os.makedirs(fp+'/Data/Games'); gid='11111111-2222-3333-4444-555555555555'
main=swf([tag(9,bytes([20,150,200])),shape(1,400,400,3000,3000,(247,227,161)),place(1,1),tag(12,geturl('http://www.poptropica.com/scenes/Island.swf?x=1','_level1')+geturl('popups/rel.swf','_level2')+geturl('http://www.poptropica.com/not/there.swf','_level3')+b'\0')])
with zipfile.ZipFile(fp+f'/Data/Games/{gid}-1.zip','w',zipfile.ZIP_DEFLATED) as z:
    z.writestr('content/www.poptropica.com/base.html','<html><object><param name="movie" value="game/Main.swf"><param name="flashvars" value="island=Shark&room=1"></object></html>')
    z.writestr('content/www.poptropica.com/game/Main.swf',main); z.writestr('content/www.poptropica.com/scenes/island.swf',swf([shape(1,4400,400,3000,3000,(200,60,40)),place(1,1)])); z.writestr('content/www.poptropica.com/game/popups/rel.swf',swf([shape(1,8400,400,3000,3000,(40,160,80)),place(1,1)]))
c=sqlite3.connect(fp+'/Data/flashpoint.sqlite'); c.execute('create table game(id,title,series,launchCommand,notes)'); c.execute('create table game_data(id,gameId,launchCommand)')
c.execute('insert into game values(?,?,?,?,?)',(gid,'Poptropica (test)','Poptropica','','')); c.execute('insert into game values(?,?,?,?,?)',('99999999-2222-3333-4444-555555555555','Poptropica (other)','','http://www.poptropica.com/x.swf','')); c.execute('insert into game_data values(1,?,?)',(gid,'http://www.poptropica.com/base.html')); c.commit()
